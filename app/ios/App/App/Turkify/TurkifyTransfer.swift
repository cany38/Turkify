import Foundation

/// Pulling music from the main device onto the phone.
///
/// Swift twin of Android's `TurkifyTransfer` (which is itself a twin of
/// `src/lib/transfer.ts`): this device asks the main device for its track
/// list and writes the missing files straight into the phone's `Musics`
/// folder. Whatever audio the main device keeps comes across - no format
/// picking.
///
/// Then the sync pass runs, which is the point of the exercise:
///  - every present track is labeled with the main device's record, including
///    its `libraryId` and `externalId`. The web app derives the track id from
///    `libraryId` ("download-..."), so the phone's copies answer to the very
///    same ids the main device's likes and playlists use.
///  - cover images come across through the same media endpoint and are wired
///    into the record.
///  - the main device's library state (likes, playlists, removals, saved
///    external tracks) is merged into the phone's file as a union.
///
/// Security model (the reason this class owns every outbound connection):
///  - The pairing token authenticates us to the main device and travels only
///    as the `turkify_lan` cookie, only to the device it belongs to.
///  - Cleartext http is allowed solely to addresses that cannot leave a
///    trusted network: loopback, RFC1918 ranges and Tailscale's 100.64.0.0/10.
///    A public address over http is refused outright.
///  - Redirects are never followed, so a hostile main device cannot bounce
///    the cookie somewhere else.
final class TurkifyTransfer {

    static let shared = TurkifyTransfer()

    static let maxFileBytes = 200 * 1024 * 1024
    /// Video podcasts run far larger; the download route allows up to 4 GB.
    static let maxVideoFileBytes = 4096 * 1024 * 1024
    /// Containers a video can land as, so the size cap can follow the kind.
    private static let videoExtensions: Set<String> = ["mp4", "m4v", "webm", "mkv", "mov", "3gp"]
    static let maxCoverBytes = 5 * 1024 * 1024
    /// Marks a file that is still being written; never an audio extension.
    private static let partSuffix = ".part-"
    private static let maxLikedIds = 5_000
    private static let maxRemovedIds = 5_000
    private static let maxPlaylists = 200
    private static let maxTrackIdsPerPlaylist = 2_000
    private static let maxExternalTracks = 2_000
    private static let maxHistoryEntries = 500
    private static let maxIdLength = 200
    /// How many copies in a row may fail before the whole transfer gives up.
    /// One bad track never ends a run, but a source that has gone fails every
    /// remaining track in turn; five in a row is well past any plausible run
    /// of individually broken files.
    private static let maxConsecutiveFailures = 5

    /// The shape the settings UI already knows how to render.
    final class Job {
        let id: String
        let deviceUrl: String
        private let lock = NSLock()
        private var _state = "running"
        private var _total = 0
        private var _copied = 0
        private var _skipped = 0
        private var _failed = 0
        private var _coversPulled = 0
        private var _libraryMerged = false
        private var _syncError: String?
        private var _settingsState: String?
        private var _settingsError: String?
        private var _historyEntries = 0
        private var _currentFile: String?
        private var _error: String?
        let startedAt = Int64(Date().timeIntervalSince1970 * 1000)
        private var _finishedAt: Int64 = 0

        init(id: String, deviceUrl: String) {
            self.id = id
            self.deviceUrl = deviceUrl
        }

        var state: String {
            get { lock.lock(); defer { lock.unlock() }; return _state }
            set { lock.lock(); _state = newValue; lock.unlock() }
        }
        var total: Int {
            get { lock.lock(); defer { lock.unlock() }; return _total }
            set { lock.lock(); _total = newValue; lock.unlock() }
        }
        var copied: Int {
            get { lock.lock(); defer { lock.unlock() }; return _copied }
            set { lock.lock(); _copied = newValue; lock.unlock() }
        }
        var skipped: Int {
            get { lock.lock(); defer { lock.unlock() }; return _skipped }
            set { lock.lock(); _skipped = newValue; lock.unlock() }
        }
        var failed: Int {
            get { lock.lock(); defer { lock.unlock() }; return _failed }
            set { lock.lock(); _failed = newValue; lock.unlock() }
        }
        var coversPulled: Int {
            get { lock.lock(); defer { lock.unlock() }; return _coversPulled }
            set { lock.lock(); _coversPulled = newValue; lock.unlock() }
        }
        var libraryMerged: Bool {
            get { lock.lock(); defer { lock.unlock() }; return _libraryMerged }
            set { lock.lock(); _libraryMerged = newValue; lock.unlock() }
        }
        var syncError: String? {
            get { lock.lock(); defer { lock.unlock() }; return _syncError }
            set { lock.lock(); _syncError = newValue; lock.unlock() }
        }
        var settingsState: String? {
            get { lock.lock(); defer { lock.unlock() }; return _settingsState }
            set { lock.lock(); _settingsState = newValue; lock.unlock() }
        }
        var settingsError: String? {
            get { lock.lock(); defer { lock.unlock() }; return _settingsError }
            set { lock.lock(); _settingsError = newValue; lock.unlock() }
        }
        var historyEntries: Int {
            get { lock.lock(); defer { lock.unlock() }; return _historyEntries }
            set { lock.lock(); _historyEntries = newValue; lock.unlock() }
        }
        var currentFile: String? {
            get { lock.lock(); defer { lock.unlock() }; return _currentFile }
            set { lock.lock(); _currentFile = newValue; lock.unlock() }
        }
        var error: String? {
            get { lock.lock(); defer { lock.unlock() }; return _error }
            set { lock.lock(); _error = newValue; lock.unlock() }
        }
        var finishedAt: Int64 {
            get { lock.lock(); defer { lock.unlock() }; return _finishedAt }
            set { lock.lock(); _finishedAt = newValue; lock.unlock() }
        }

        func toJson() -> [String: Any] {
            return [
                "id": id,
                "deviceUrl": deviceUrl,
                "state": state,
                "total": total,
                "copied": copied,
                "skipped": skipped,
                "failed": failed,
                "coversPulled": coversPulled,
                "libraryMerged": libraryMerged,
                "syncError": syncError ?? NSNull(),
                "settingsState": settingsState ?? NSNull(),
                "settingsError": settingsError ?? NSNull(),
                "historyEntries": historyEntries,
                "currentFile": currentFile ?? NSNull(),
                "error": error ?? NSNull(),
                "startedAt": startedAt,
                "finishedAt": finishedAt == 0 ? NSNull() : finishedAt,
            ]
        }
    }

    private static let jobLock = NSLock()
    private static var currentJob: Job?
    private static var cancelRequested = false
    private static let transferSession: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 120
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: configuration, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }()

    // MARK: - Job control

    static func current() -> Job? {
        jobLock.lock()
        defer { jobLock.unlock() }
        return currentJob
    }

    static func cancelCurrent() {
        jobLock.lock()
        cancelRequested = true
        jobLock.unlock()
    }

    /// Starts the pull on a worker task; progress is polled via current().
    @discardableResult
    static func start(id: String, deviceUrl: String, token: String, storage: TurkifyStorage) -> Job {
        jobLock.lock()
        if let existing = currentJob, existing.state == "running" {
            jobLock.unlock()
            return existing
        }
        cancelRequested = false
        let job = Job(id: id, deviceUrl: deviceUrl)
        currentJob = job
        jobLock.unlock()

        Task.detached(priority: .userInitiated) {
            await run(job, deviceUrl: deviceUrl, token: token, storage: storage)
        }
        return job
    }

    private static func run(_ job: Job, deviceUrl: String, token: String, storage: TurkifyStorage) async {
        var remote: [[String: Any]] = []
        do {
            remote = try fetchRemoteTracks(deviceUrl, token)
            // Whatever an interrupted run left half-written goes before a byte
            // of this one is fetched.
            sweepPartials(storage)
            // The main device's hidden ids, read before the copy pass: hidden
            // tracks are neither copied nor shown, so both libraries agree.
            // Best-effort - a failure here only skips the exclusion; the merge
            // below reports it on the job.
            let libraryBody = fetchLibraryBodyOrNull(deviceUrl, token)
            let pcRemoved = parseRemovedIds(libraryBody)
            let local = localTrackNames(storage)
            var pending: [[String: Any]] = []
            var seen = Set<String>()
            for track in remote {
                guard let name = TurkifySupport.safePulledAudioFileName(track["fileName"] as? String) else { continue }
                let key = name.lowercased()
                if local.contains(key) || seen.contains(key) { continue }
                if isPcHidden(track, pcRemoved) { continue }
                seen.insert(key)
                pending.append(track)
            }
            job.skipped = remote.count - pending.count
            job.total = pending.count

            // Reset by every success: what matters is failures in a row, not
            // the total, so a handful of bad files spread through a big run is fine.
            var consecutiveFailures = 0
            for track in pending {
                if isCancelled() { break }
                guard let fileName = TurkifySupport.safePulledAudioFileName(track["fileName"] as? String) else { continue }
                job.currentFile = (track["title"] as? String) ?? fileName
                do {
                    try await copyOne(deviceUrl, token, track, fileName, job, storage)
                    job.copied += 1
                    consecutiveFailures = 0
                } catch {
                    if isCancelled() { break }
                    // One bad track must not end the whole transfer.
                    job.failed += 1
                    consecutiveFailures += 1
                    // But a source that has gone must end it now. Without this
                    // the run worked through every remaining song against a
                    // device that was no longer there, showing "copying" the
                    // whole time and never saying what went wrong.
                    if !probe(deviceUrl) {
                        if isCancelled() { break }
                        job.state = "error"
                        job.error = "Cihaz bağlantısı koptu. \(job.copied) parça alındı, aktarım durduruldu."
                        break
                    }
                    if consecutiveFailures >= maxConsecutiveFailures {
                        job.state = "error"
                        job.error = "Üst üste \(consecutiveFailures) parça alınamadı. \(job.copied) parça alındı, aktarım durduruldu."
                        break
                    }
                }
            }
            if isCancelled() {
                job.state = "cancelled"
            } else if job.state != "error" {
                // The sync pass runs BEFORE "done" is published: the settings
                // UI announces the finished job to the library hooks, and that
                // announcement must observe the merged lists, not the
                // pre-merge file. Its failure still keeps finished audio.
                do {
                    try pullExtras(job, deviceUrl, token, storage, remote, libraryBody)
                } catch {
                    if job.syncError == nil {
                        job.syncError = error.localizedDescription
                    }
                }
                job.state = "done"
            }
        } catch {
            job.state = isCancelled() ? "cancelled" : "error"
            job.error = error.localizedDescription
        }

        job.currentFile = nil
        job.finishedAt = Int64(Date().timeIntervalSince1970 * 1000)
    }

    private static func isCancelled() -> Bool {
        jobLock.lock()
        defer { jobLock.unlock() }
        return cancelRequested
    }

    // MARK: - Fetching

    /// Reads the main device's track list; anything unusable is dropped.
    private static func fetchRemoteTracks(_ deviceUrl: String, _ token: String) throws -> [[String: Any]] {
        guard let url = URL(string: deviceUrl + "/api/media/list") else {
            throw TurkifyTransferFailure("Geçersiz cihaz adresi.")
        }
        let (data, status) = try request(url, token: token)
        if status == 403 {
            throw TurkifyTransferFailure("Ana cihaz reddetti. Cihazı eşleşme adresiyle yeniden ekle.")
        }
        guard (200..<300).contains(status) else {
            throw TurkifyTransferFailure("Ana cihaz listeyi vermedi (HTTP \(status)).")
        }
        let body = String(data: data, encoding: .utf8) ?? ""
        let parsed = TurkifySupport.parseArray(body)
        guard !parsed.isEmpty || body.hasPrefix("[") else {
            throw TurkifyTransferFailure("Ana cihaz beklenmeyen bir liste döndü.")
        }
        return parsed
    }

    /**
     * Clears staging files an interrupted run left behind.
     *
     * A process that is killed mid-copy cannot delete its own temporary, so
     * the bytes that had landed stay on disk. Nothing plays them - the
     * library reads audio extensions only, and `.part-...` is not one - but
     * they are dead weight. Swept at the start of a run rather than at the
     * end of the failed one, which by definition never got the chance.
     */
    @discardableResult
    private static func sweepPartials(_ storage: TurkifyStorage) -> Int {
        let entries = (try? FileManager.default.contentsOfDirectory(
            at: storage.musicDirectory, includingPropertiesForKeys: nil)) ?? []
        var removed = 0
        for entry in entries {
            // Only a name copyOne itself writes - `<file>.part-<pid>-<UUID>` -
            // anchored at the end. A user's own song may contain ".part-" and
            // deleting it here would be a track gone for good.
            if entry.lastPathComponent.range(of: #"\.part-\d+-[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$"#,
                                             options: .regularExpression) == nil { continue }
            do {
                try FileManager.default.removeItem(at: entry)
                removed += 1
            } catch {
                // Held open by something else; the next run tries again.
            }
        }
        return removed
    }

    /// Copies one file down. Streams to a temporary name and renames on
    /// success, so an interrupted transfer never leaves a half track that
    /// looks playable. Bytes stream instead of buffering: a 200 MB FLAC
    /// must never sit fully in RAM.
    private static func copyOne(_ deviceUrl: String, _ token: String, _ track: [String: Any], _ fileName: String, _ job: Job, _ storage: TurkifyStorage) async throws {
        let encoded = fileName.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? fileName
        guard let url = URL(string: deviceUrl + "/api/media?f=" + encoded) else {
            throw TurkifyTransferFailure("Geçersiz istek.")
        }
        var httpRequest = try checkedRequest(url, token: token)
        let (bytes, response) = try await transferSession.bytes(for: httpRequest)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw TurkifyTransferFailure("HTTP \(status)")
        }

        guard let target = storage.safeChild(fileName) else {
            throw TurkifyTransferFailure("Geçersiz dosya adı.")
        }
        // A video podcast is allowed the size its download got; the audio cap
        // stays where it was for songs.
        let limit = videoExtensions.contains(TurkifySupport.pathExtension(fileName))
            ? maxVideoFileBytes
            : maxFileBytes
        // Unique per attempt: a leftover from a killed run must never be appended to or mistaken for this one's staging file.
        let temporary = target.deletingLastPathComponent()
            .appendingPathComponent(target.lastPathComponent + "\(partSuffix)\(ProcessInfo.processInfo.processIdentifier)-\(UUID().uuidString)")
        FileManager.default.createFile(atPath: temporary.path, contents: nil)
        let handle = try FileHandle(forWritingTo: temporary)
        defer { try? handle.close() }

        var written = 0
        var buffer = Data()
        buffer.reserveCapacity(256 * 1024)
        var iterator = bytes.makeAsyncIterator()
        func flushBuffer() throws {
            if !buffer.isEmpty {
                try handle.write(contentsOf: buffer)
                buffer.removeAll(keepingCapacity: true)
            }
        }
        while let byte = try await iterator.next() {
            if isCancelled() {
                try? handle.close()
                try? FileManager.default.removeItem(at: temporary)
                throw TurkifyTransferFailure("İptal edildi.")
            }
            written += 1
            buffer.append(byte)
            if buffer.count >= 256 * 1024 {
                try flushBuffer()
            }
            if written > limit {
                try? handle.close()
                try? FileManager.default.removeItem(at: temporary)
                throw TurkifyTransferFailure("Dosya çok büyük.")
            }
        }
        try flushBuffer()
        try? handle.close()
        guard written > 0 else {
            try? FileManager.default.removeItem(at: temporary)
            throw TurkifyTransferFailure("Boş dosya.")
        }
        // The cover and the record are written before that rename, because the
        // rename is what publishes the track: by the time the library can see
        // the file, it already has its title and its art.
        // A file already here keeps its record: relabelOne maps its old id.
        if !FileManager.default.fileExists(atPath: target.path) {
            do {
                var coverFile = TurkifySupport.safeImageName(track["coverFile"] as? String)
                if let name = coverFile {
                    if let cover = storage.safeChild(name),
                       FileManager.default.fileExists(atPath: cover.path) {
                        // Already here; keep the reference.
                    } else if pullCover(deviceUrl, token, name, storage) {
                        job.coversPulled += 1
                    } else {
                        coverFile = nil
                    }
                }
                var libraryId = validId(track["libraryId"] as? String)
                    ? (track["libraryId"] as? String)!
                    : ""
                if libraryId.isEmpty {
                    libraryId = UUID().uuidString
                }
                let stem = String(fileName[..<fileName.lastIndex(of: ".")!])
                var meta: [String: Any] = [
                    "title": orStem(track["title"] as? String ?? "", stem),
                    "artist": track["artist"] as? String ?? "",
                    "album": track["album"] as? String ?? "",
                    "duration": track["duration"] as? NSNumber ?? 0,
                    "libraryId": libraryId,
                ]
                let externalId = track["externalId"] as? String ?? ""
                if externalId.hasPrefix("youtube-") || externalId.hasPrefix("spotify-") {
                    meta["origin"] = externalId.hasPrefix("youtube-") ? "youtube" : "spotify"
                    meta["externalId"] = externalId
                }
                if let coverFile = coverFile {
                    meta["coverFile"] = coverFile
                }
                try storage.writeMetaEntry(fileName, meta)
            } catch {
                try? FileManager.default.removeItem(at: temporary)
                throw error
            }
        }
        do {
            if FileManager.default.fileExists(atPath: target.path) {
                _ = try FileManager.default.replaceItemAt(target, withItemAt: temporary)
            } else {
                try FileManager.default.moveItem(at: temporary, to: target)
            }
        } catch {
            try? FileManager.default.removeItem(at: temporary)
            throw error
        }
    }

    /// Quick reachability probe; any HTTP reply counts as online. No token attached.
    static func probe(_ deviceUrl: String) -> Bool {
        guard let url = URL(string: deviceUrl + "/api/server") else { return false }
        var request = URLRequest(url: url)
        request.timeoutInterval = 2.5
        // The probe never carries the token, and a 403 still proves alive.
        // Blocking dataTask: the callers are synchronous (the devices route)
        // or the copy loop's probe check, and URLSession answers on its own
        // queue, so waiting here is safe.
        var online = false
        let semaphore = DispatchSemaphore(value: 0)
        let task = transferSession.dataTask(with: request) { _, response, error in
            if error == nil, response is HTTPURLResponse {
                online = true
            }
            semaphore.signal()
        }
        task.resume()
        semaphore.wait()
        return online
    }

    // MARK: - Sync pass

    /// Second pass once the audio is down: label every present track with the
    /// main device's record and cover, then merge the main device's library
    /// state (likes, playlists) into the phone's.
    private static func pullExtras(_ job: Job, _ deviceUrl: String, _ token: String,
                                   _ storage: TurkifyStorage,
                                   _ remote: [[String: Any]], _ libraryBody: String?) throws {
        // Shared settings (keys, format, eq) ride along when the main device
        // staged them; absent staging is the normal case and stays silent.
        let settings = pullSettings(deviceUrl, token, storage)
        job.settingsState = settings.state
        job.settingsError = settings.error
        job.historyEntries = settings.historyEntries

        // Track ids that relabeling changes, "download-<old>" -> "download-<new>",
        // so the phone's existing likes keep pointing at the same music.
        var mapping: [String: String] = [:]
        let metadata = storage.metaSnapshot()

        for track in remote {
            if isCancelled() { return }
            guard let fileName = TurkifySupport.safePulledAudioFileName(track["fileName"] as? String) else { continue }
            guard let audio = storage.safeChild(fileName),
                  FileManager.default.fileExists(atPath: audio.path) else { continue }

            do {
                try relabelOne(job, deviceUrl, token, storage, metadata, &mapping, track, fileName)
            } catch {
                // One broken record must not kill the merge of everything
                // else; the first cause is kept for the job report.
                if job.syncError == nil {
                    job.syncError = "Bazı parça kayıtları yazılamadı (\(error.localizedDescription))."
                }
            }
        }

        if !isCancelled() {
            do {
                try mergeLibrary(job, deviceUrl, token, storage, mapping, remote, libraryBody)
            } catch {
                if job.syncError == nil {
                    job.syncError = "Listeler birleştirilemedi (\(error.localizedDescription))."
                }
            }
        }
    }

    /// Labels one present track with the main device's record and cover.
    private static func relabelOne(_ job: Job, _ deviceUrl: String, _ token: String,
                                   _ storage: TurkifyStorage,
                                   _ metadata: [String: Any], _ mapping: inout [String: String],
                                   _ track: [String: Any], _ fileName: String) throws {
        // Cover: keep an already-present image, fetch a missing one, and
        // only then let the record reference it.
        var coverFile = TurkifySupport.safeImageName(track["coverFile"] as? String)
        if let name = coverFile {
            let cover = storage.safeChild(name)
            if cover == nil || !FileManager.default.fileExists(atPath: cover!.path) {
                if pullCover(deviceUrl, token, name, storage) {
                    job.coversPulled += 1
                } else {
                    coverFile = nil
                }
            }
        }

        let existing = metadata[fileName] as? [String: Any]
        let oldLibraryId = existing?["libraryId"] as? String
        var libraryId = validId(track["libraryId"] as? String)
            ? (track["libraryId"] as? String)!
            : (validId(oldLibraryId) ? oldLibraryId! : "")
        if libraryId.isEmpty {
            libraryId = UUID().uuidString
        }
        if let oldLibraryId = oldLibraryId, validId(oldLibraryId), oldLibraryId != libraryId {
            mapping["download-\(oldLibraryId)"] = "download-\(libraryId)"
        }

        let stem = String(fileName[..<fileName.lastIndex(of: ".")!])
        var meta: [String: Any] = [
            "title": orStem(track["title"] as? String ?? "", stem),
            "artist": track["artist"] as? String ?? "",
            "album": track["album"] as? String ?? "",
            "duration": track["duration"] as? NSNumber ?? 0,
            "libraryId": libraryId,
        ]
        let externalId = track["externalId"] as? String ?? ""
        if externalId.hasPrefix("youtube-") || externalId.hasPrefix("spotify-") {
            meta["origin"] = externalId.hasPrefix("youtube-") ? "youtube" : "spotify"
            meta["externalId"] = externalId
        }
        if let coverFile = coverFile {
            meta["coverFile"] = coverFile
        }
        // Earlier names and ids stay on the record: the page maps them to this
        // song, so remixes and play counts kept under an old id follow it.
        if let previousNames = existing?["previousFileNames"] as? [Any], !previousNames.isEmpty {
            meta["previousFileNames"] = previousNames
        }
        var previousIds = (existing?["previousLibraryIds"] as? [Any] ?? [])
            .compactMap { $0 as? String }
            .filter { validId($0) }
        if let oldLibraryId = oldLibraryId, validId(oldLibraryId), oldLibraryId != libraryId {
            previousIds.removeAll { $0 == oldLibraryId }
            previousIds.append(oldLibraryId)
        }
        previousIds.removeAll { $0 == libraryId }
        if !previousIds.isEmpty {
            meta["previousLibraryIds"] = Array(previousIds.suffix(50))
        }

        var unchanged = false
        if let existing = existing {
            var compare = existing
            compare.removeValue(forKey: "updatedAt")
            unchanged = TurkifySupport.jsonDeepEqual(compare, meta)
        }
        if !unchanged {
            try storage.writeMetaEntry(fileName, meta)
        }
    }

    /**
     * Pulls the settings bundle the main device staged for transfer (API
     * keys, audio format, eq, remix defaults). Validated field by field;
     * anything malformed is dropped, an empty bundle is not stored, and a
     * missing staging is simply skipped. The web layer adopts only its own
     * blanks, so nothing set on the phone is ever overwritten here.
     */
    private static func pullSettings(_ deviceUrl: String, _ token: String, _ storage: TurkifyStorage)
        -> (state: String, error: String?, historyEntries: Int) {
        guard let keysUrl = URL(string: deviceUrl + "/api/device-keys") else {
            return ("", "Geçersiz cihaz adresi.", 0)
        }
        do {
            let (data, status) = try request(keysUrl, token: token)
            guard (200..<300).contains(status) else {
                return ("", "API ve geçmiş paketi alınamadı (HTTP \(status)).", 0)
            }
            guard let bundle = TurkifySupport.parseObject(String(data: data, encoding: .utf8))["bundle"] as? [String: Any] else {
                return ("not-staged", nil, 0)
            }
            let cleaned = cleanSharedBundle(bundle)
            let history = cleaned["history"] as? [String: Any]
            if cleaned.isEmpty {
                return ("", "Paylaşılan API ve geçmiş paketi geçersiz veya boş.", 0)
            }
            try storage.writeSharedSettings(cleaned)
            return ("pulled", nil, history?.count ?? 0)
        } catch {
            return ("", "API ve geçmiş paketi işlenemedi: \(error.localizedDescription)", 0)
        }
    }

    static func cleanSharedBundle(_ bundle: [String: Any]) -> [String: Any] {
        var out: [String: Any] = [:]
        // Spotify keys from an older device are dropped: search needs none now.
        if let youtube = bundle["youtube"] as? [String: Any] {
            let key = (youtube["apiKey"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if key.range(of: "^AIza[0-9A-Za-z_-]{35}$", options: .regularExpression) != nil {
                out["youtube"] = ["apiKey": key]
            }
        }
        let format = bundle["audioFormat"] as? String ?? ""
        if format == "aac" || format == "opus" {
            out["audioFormat"] = format
        }
        if let eq = bundle["eq"] as? [Any], eq.count == 8 {
            var clean: [Any] = []
            var ok = true
            for value in eq {
                guard let number = value as? NSNumber, number.doubleValue >= -20, number.doubleValue <= 20 else {
                    ok = false
                    break
                }
                clean.append(number)
            }
            if ok { out["eq"] = clean }
        }
        if let remix = bundle["remix"] as? [String: Any] {
            let speed = remix["speed"] as? NSNumber
            let reverb = remix["reverb"] as? NSNumber
            let bass = remix["bass"] as? NSNumber
            if let speed = speed, let reverb = reverb, let bass = bass,
               speed.doubleValue >= 0.5, speed.doubleValue <= 1.5,
               reverb.doubleValue >= 0, reverb.doubleValue <= 1,
               bass.doubleValue >= 0, bass.doubleValue <= 1 {
                out["remix"] = ["speed": speed, "reverb": reverb, "bass": bass]
            }
        }
        if let history = bundle["history"] as? [String: Any] {
            let clean = cleanHistory(history)
            if !clean.isEmpty { out["history"] = clean }
        }
        if let trackRemix = bundle["trackRemix"] as? [String: Any] {
            let clean = cleanTrackRemix(trackRemix)
            if !clean.isEmpty { out["trackRemix"] = clean }
        }
        return out
    }

    /// Per-track remix entries validated and capped; defaults drop out.
    static func cleanTrackRemix(_ trackRemix: [String: Any]) -> [String: Any] {
        var out: [String: Any] = [:]
        for (id, value) in trackRemix {
            guard !id.isEmpty, id.count <= TurkifyTransfer.maxIdLength, !id.hasPrefix("blob:"),
                  let record = value as? [String: Any] else { continue }
            let speed = record["speed"] as? NSNumber
            let reverb = record["reverb"] as? NSNumber
            let bass = record["bass"] as? NSNumber
            guard let speed = speed, let reverb = reverb, let bass = bass,
                  speed.doubleValue.isFinite, reverb.doubleValue.isFinite, bass.doubleValue.isFinite else { continue }
            let isDefault = speed.doubleValue == 1.0 && reverb.doubleValue == 0.0 && bass.doubleValue == 0.0
            if isDefault { continue }
            out[id] = ["speed": speed, "reverb": reverb, "bass": bass]
            if out.count >= TurkifyTransfer.maxHistoryEntries { break }
        }
        return out
    }

    /// History entries validated and capped; the web layer merges them idempotently.
    private static func cleanHistory(_ history: [String: Any]) -> [String: Any] {
        var entries: [(id: String, count: Int, lastPlayed: Double)] = []
        for (id, value) in history {
            guard !id.isEmpty, id.count <= TurkifyTransfer.maxIdLength, !id.hasPrefix("blob:"),
                  let record = value as? [String: Any] else { continue }
            let count = (record["count"] as? NSNumber)?.intValue ?? -1
            let lastPlayed = (record["lastPlayed"] as? NSNumber)?.doubleValue ?? Double.nan
            guard count >= 0, lastPlayed.isFinite else { continue }
            entries.append((id, count, lastPlayed))
        }
        entries.sort { left, right in
            if left.count != right.count { return left.count > right.count }
            return left.lastPlayed > right.lastPlayed
        }
        var out: [String: Any] = [:]
        for entry in entries.prefix(TurkifyTransfer.maxHistoryEntries) {
            out[entry.id] = ["count": entry.count, "lastPlayed": entry.lastPlayed]
        }
        return out
    }

    /**
     * Union-merges the main device's library state into the phone's file.
     * Likes and saved external tracks are plain id unions; local entries come
     * first so the user's own ordering wins. Playlists merge by id or name:
     * an existing playlist gains the remote tracks it is missing, a
     * remote-only playlist is adopted whole.
     *
     * Removals are owned by the main device for its own tracks: the phone
     * keeps its own non-PC removals (catalog hides, external ids) and adopts
     * the main device's current list for everything the main device tracks.
     */
    private static func mergeLibrary(_ job: Job, _ deviceUrl: String, _ token: String,
                                     _ storage: TurkifyStorage,
                                     _ mapping: [String: String],
                                     _ remote: [[String: Any]], _ libraryBody: String?) throws {
        let body = libraryBody ?? fetchLibraryBodyOrNull(deviceUrl, token)
        guard let body = body else {
            job.syncError = "Listeler alınamadı. Şarkılar duruyor."
            return
        }
        guard let remoteState = TurkifySupport.parseObject(body)["state"] as? [String: Any] else {
            job.syncError = "Ana cihaz liste vermedi. Şarkılar duruyor."
            return
        }

        let pcIds = pcLibraryIds(remote)
        // Under the same lock as a page's save, so neither overwrites the other.
        try storage.updateLibraryAtomically { local in
            var state: [String: Any] = [:]
            state["likedIds"] = mergeIdLists(
                local?["likedIds"] as? [Any],
                remoteState["likedIds"] as? [Any],
                mapping, TurkifyTransfer.maxLikedIds)
            state["removedTrackIds"] = mergeRemovals(
                local?["removedTrackIds"] as? [Any],
                remoteState["removedTrackIds"] as? [Any],
                mapping, pcIds)
            state["externalTracks"] = mergeExternalTracks(
                local?["externalTracks"] as? [Any],
                remoteState["externalTracks"] as? [Any])
            state["playlists"] = mergePlaylists(
                local?["playlists"] as? [Any],
                remoteState["playlists"] as? [Any],
                mapping)
            return state
        }
        job.libraryMerged = true
    }

    /**
     * Removal merge with a clear owner: the main device owns removals for the
     * tracks it tracks. The phone keeps its own removals for everything else
     * and adopts the main device's current list for the rest. A stale
     * pre-v6 entry - main-device-tracked but no longer hidden there - drops
     * out instead of hiding music forever.
     */
    private static func mergeRemovals(_ local: [Any]?, _ remote: [Any]?, _ mapping: [String: String],
                                      _ pcLibraryIds: Set<String>) -> [Any] {
        var keptLocal: [Any] = []
        if let local = local {
            for value in local {
                let id = (value as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !id.isEmpty, id.count <= TurkifyTransfer.maxIdLength else { continue }
                if id.hasPrefix("download-") && pcLibraryIds.contains(String(id.dropFirst("download-".count))) {
                    continue
                }
                keptLocal.append(id)
            }
        }
        return mergeIdLists(keptLocal, remote, mapping, TurkifyTransfer.maxRemovedIds)
    }

    /// Best-effort read of the main device's library body; nil when unreachable.
    private static func fetchLibraryBodyOrNull(_ deviceUrl: String, _ token: String) -> String? {
        guard let url = URL(string: deviceUrl + "/api/library") else { return nil }
        if let (data, status) = try? request(url, token: token), (200..<300).contains(status) {
            return String(data: data, encoding: .utf8)
        }
        return nil
    }

    /// The main device's current removal ids (download-... and otherwise).
    private static func parseRemovedIds(_ libraryBody: String?) -> Set<String> {
        var ids = Set<String>()
        guard let libraryBody = libraryBody,
              let state = TurkifySupport.parseObject(libraryBody)["state"] as? [String: Any],
              let removed = state["removedTrackIds"] as? [Any] else {
            return ids
        }
        for value in removed {
            let id = (value as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !id.isEmpty && id.count <= TurkifyTransfer.maxIdLength {
                ids.insert(id)
            }
        }
        return ids
    }

    /// Whether this remote track is hidden on the main device.
    private static func isPcHidden(_ track: [String: Any], _ pcRemoved: Set<String>) -> Bool {
        let libraryId = track["libraryId"] as? String ?? ""
        return validId(libraryId) && pcRemoved.contains("download-\(libraryId)")
    }

    /// The libraryIds the main device currently tracks (its physical files).
    private static func pcLibraryIds(_ remote: [[String: Any]]) -> Set<String> {
        var ids = Set<String>()
        for track in remote {
            if let libraryId = track["libraryId"] as? String, validId(libraryId) {
                ids.insert(libraryId)
            }
        }
        return ids
    }

    // MARK: - Merge primitives

    private static func mergeIdLists(_ local: [Any]?, _ remote: [Any]?, _ mapping: [String: String], _ cap: Int) -> [Any] {
        var out: [Any] = []
        var seen = Set<String>()
        // Past the cap the oldest go, never the newest: build the full union
        // first, then keep its tail so the remote's newest entries survive.
        appendIds(&out, &seen, local, mapping, Int.max)
        appendIds(&out, &seen, remote, nil, Int.max)
        if out.count > cap {
            return Array(out.suffix(cap))
        }
        return out
    }

    private static func appendIds(_ out: inout [Any], _ seen: inout Set<String>,
                                  _ ids: [Any]?, _ mapping: [String: String]?, _ cap: Int) {
        guard let ids = ids else { return }
        for value in ids where out.count < cap {
            var id = (value as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, id.count <= TurkifyTransfer.maxIdLength, !id.hasPrefix("blob:") else { continue }
            if let mapping = mapping, let mapped = mapping[id] {
                id = mapped
            }
            if seen.contains(id) { continue }
            seen.insert(id)
            out.append(id)
        }
    }

    /// External tracks are cached search cards: local ones stay, unseen remote ones join.
    private static func mergeExternalTracks(_ local: [Any]?, _ remote: [Any]?) -> [Any] {
        var out: [Any] = []
        var seen = Set<String>()
        appendExternal(&out, &seen, local)
        appendExternal(&out, &seen, remote)
        return out
    }

    private static func appendExternal(_ out: inout [Any], _ seen: inout Set<String>, _ tracks: [Any]?) {
        guard let tracks = tracks else { return }
        for value in tracks where out.count < TurkifyTransfer.maxExternalTracks {
            guard let track = value as? [String: Any] else { continue }
            let key = "\(track["source"] as? String ?? "")|\(track["id"] as? String ?? "")"
            if key == "|" || seen.contains(key) { continue }
            seen.insert(key)
            out.append(track)
        }
    }

    private static func mergePlaylists(_ local: [Any]?, _ remote: [Any]?, _ mapping: [String: String]) -> [Any] {
        var merged: [[String: Any]] = []
        if let local = local {
            for value in local where merged.count < TurkifyTransfer.maxPlaylists {
                guard let playlist = value as? [String: Any], isShapedPlaylist(playlist) else { continue }
                merged.append(playlist)
            }
        }
        if let remote = remote {
            for value in remote where merged.count < TurkifyTransfer.maxPlaylists {
                guard let playlist = value as? [String: Any], isShapedPlaylist(playlist) else { continue }

                let targetIndex = merged.firstIndex { candidate in
                    (candidate["id"] as? String ?? "") == (playlist["id"] as? String ?? "")
                        || (candidate["name"] as? String ?? "") == (playlist["name"] as? String ?? "")
                }
                guard let targetIndex = targetIndex else {
                    merged.append(playlist)
                    continue
                }
                // Same list on both sides: the phone's tracks stay, the main
                // device's unseen ones join at the end. Past the cap the
                // oldest go, never the newest.
                var target = merged[targetIndex]
                var trackIds = target["trackIds"] as? [Any] ?? []
                var seen = Set(trackIds.compactMap { $0 as? String })
                appendIds(&trackIds, &seen, playlist["trackIds"] as? [Any], nil, Int.max)
                if trackIds.count > TurkifyTransfer.maxTrackIdsPerPlaylist {
                    trackIds = Array(trackIds.suffix(TurkifyTransfer.maxTrackIdsPerPlaylist))
                }
                target["trackIds"] = trackIds
                merged[targetIndex] = target
            }
        }
        return merged
    }

    /// Sanity shape for a playlist; deeper cleaning already happened on the main device.
    private static func isShapedPlaylist(_ playlist: [String: Any]) -> Bool {
        guard let id = playlist["id"] as? String, !id.isEmpty, id.count <= TurkifyTransfer.maxIdLength,
              let name = playlist["name"] as? String,
              !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, name.count <= 60,
              playlist["trackIds"] is [Any],
              playlist["createdAt"] != nil else {
            return false
        }
        return true
    }

    // MARK: - Covers and helpers

    private static func pullCover(_ deviceUrl: String, _ token: String, _ coverFile: String, _ storage: TurkifyStorage) -> Bool {
        guard let target = storage.safeChild(coverFile) else { return false }
        let encoded = coverFile.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? coverFile
        guard let url = URL(string: deviceUrl + "/api/media?f=" + encoded) else { return false }
        do {
            let (data, status) = try request(url, token: token)
            guard (200..<300).contains(status), !data.isEmpty, data.count <= TurkifyTransfer.maxCoverBytes else {
                return false
            }
            try data.write(to: target, options: .atomic)
            return true
        } catch {
            return false
        }
    }

    /// Lowercased audio names already on this device, so the same track is
    /// not fetched twice. Covers, bookkeeping files and interrupted copies
    /// are excluded.
    private static func localTrackNames(_ storage: TurkifyStorage) -> Set<String> {
        var names = Set<String>()
        let entries = (try? FileManager.default.contentsOfDirectory(at: storage.musicDirectory, includingPropertiesForKeys: nil)) ?? []
        for entry in entries {
            guard !entry.lastPathComponent.hasPrefix(".") else { continue }
            let lowered = entry.lastPathComponent.lowercased()
            guard let dot = lowered.lastIndex(of: "."), dot != lowered.startIndex else { continue }
            guard TurkifySupport.isAudioExtension(String(lowered[dot...])) else { continue }
            names.insert(lowered)
        }
        return names
    }

    private static func orStem(_ title: String, _ stem: String) -> String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? stem : trimmed
    }

    static func validId(_ input: String?) -> Bool {
        return TurkifySupport.validId(input)
    }

    // MARK: - Networking

    /**
     * The single place outbound traffic to a registered device is opened.
     * Enforces the cleartext policy before anything (including the token)
     * touches the wire; redirects are blocked by the session delegate.
     */
    private static func checkedRequest(_ url: URL, token: String?) throws -> URLRequest {
        if url.scheme == "http" && !TurkifySupport.isTrustworthyCleartextHost(url.host) {
            throw TurkifyTransferFailure(
                "Genel adrese şifreli olmayan bağlantı kullanılmaz. "
                    + "Cihazı Tailscale adresiyle (100.x.x.x) veya https ile ekleyin.")
        }
        var httpRequest = URLRequest(url: url)
        if let token = token {
            httpRequest.setValue("turkify_lan=\(token)", forHTTPHeaderField: "Cookie")
            httpRequest.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            httpRequest.setValue(token, forHTTPHeaderField: "X-Turkify-Token")
        }
        return httpRequest
    }

    private static func request(_ url: URL, token: String?) throws -> (Data, Int) {
        let httpRequest = try checkedRequest(url, token: token)
        let semaphore = DispatchSemaphore(value: 0)
        var outcome: Swift.Result<(Data, URLResponse), Error> = .failure(TurkifyTransferFailure("Cihaza bağlanılamadı."))
        let task = transferSession.dataTask(with: httpRequest) { data, response, error in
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
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        return (data, status)
    }
}

struct TurkifyTransferFailure: Error, LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { return message }
}

/// A URLSession delegate that never follows redirects, so a hostile main
/// device cannot bounce the pairing cookie somewhere else.
final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
