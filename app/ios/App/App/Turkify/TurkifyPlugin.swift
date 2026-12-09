import Foundation
import AVFoundation
import Capacitor
import Photos
import UIKit

/// The single native bridge the page talks to. One `request` method, the
/// same contract Android's `TurkifyPlugin` serves: a relative /api/ path in,
/// a {status, body, headers} response out. Routes the page does not know
/// about answer 501 instead of vanishing.
@objc(TurkifyPlugin)
public class TurkifyPlugin: CAPPlugin, CAPBridgedPlugin {

    public let identifier = "TurkifyPlugin"
    public let jsName = "Turkify"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "request", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveWrappedImage", returnType: CAPPluginReturnPromise),
    ]

    private let workQueue = DispatchQueue(label: "turkify.plugin", qos: .userInitiated)
    private lazy var searchService = TurkifySearchService()
    private lazy var verifyService = TurkifyVerify()

    /// Playback and badge probes resolve before any download has run, so the
    /// Python side is told where `cookies.txt` lives up front.
    public override func load() {
        TurkifyPython.setMusicDirectory(TurkifyStorage.shared.musicDirectory.path)
    }

    /// Saves a Wrapped story PNG straight into the iPhone photo library.
    @objc func saveWrappedImage(_ call: CAPPluginCall) {
        guard let encoded = call.getString("data"),
              let data = Data(base64Encoded: encoded),
              UIImage(data: data) != nil else {
            call.reject("Görsel verisi okunamadı.")
            return
        }
        let fileName = call.getString("fileName") ?? "turkify-wrapped.png"
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
            guard status == .authorized || status == .limited else {
                call.reject("Galeriye kaydetmek için fotoğraf izni gerekiyor.")
                return
            }
            PHPhotoLibrary.shared().performChanges({
                let request = PHAssetCreationRequest.forAsset()
                let options = PHAssetResourceCreationOptions()
                options.originalFilename = fileName
                request.addResource(with: .photo, data: data, options: options)
            }, completionHandler: { success, error in
                if success {
                    call.resolve(["saved": true])
                } else {
                    call.reject("Galeriye kaydedilemedi: \(error?.localizedDescription ?? "bilinmeyen hata")")
                }
            })
        }
    }

    /// One entry per running download: where the Python side writes its
    /// percentage, and the ids the user has asked to stop.
    private let downloadLock = NSLock()
    private var downloadProgressPaths: [String: String] = [:]
    private var downloadCancelled: Set<String> = []

    @objc func request(_ call: CAPPluginCall) {
        let url = call.getString("url") ?? ""
        let method = (call.getString("method") ?? "GET").uppercased()
        let body = call.getString("body")
        let headers = call.getObject("headers") ?? [:]

        workQueue.async { [weak self] in
            guard let self = self else { return }
            self.dispatch(call, url: url, method: method, body: body, headers: headers)
        }
    }

    private func dispatch(_ call: CAPPluginCall, url: String, method: String,
                          body: String?, headers: JSObject) {
        guard let route = TurkifySupport.routeFor(url) else {
            resolveJson(call, 400, TurkifySupport.jsonError("Geçersiz native istek."))
            return
        }

        // BUG-6-A9-03: the routes that reach the network run on a global queue.
        // A serial work queue would hold every other bridge call (playback
        // state, library, download progress) behind their 12-20 s timeouts.
        // The lazy services are resolved here, on the serial queue, so two
        // concurrent network calls cannot race their initialisation.
        if TurkifyPlugin.isNetworkRoute(route, method: method) {
            let search = searchService
            let verify = verifyService
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self = self else { return }
                self.dispatchNetwork(call, route: route, url: url, method: method,
                                     body: body, headers: headers,
                                     search: search, verify: verify)
            }
            return
        }

        // Binary uploads (the Files page) arrive base64-encoded; decode once
        // here so the media route can write raw bytes.
        var bodyData = body.map { Data($0.utf8) }
        if let encoding = headerValue(headers, "x-turkify-body-encoding"),
           encoding.lowercased() == "base64" {
            bodyData = Data(base64Encoded: body ?? "")
            if bodyData == nil {
                resolveJson(call, 400, TurkifySupport.jsonError("Gövde çözülemedi."))
                return
            }
        }

        do {
            switch (route, method) {
            case ("/api/server", "GET"):
                resolveJson(call, 200, [
                    "running": true,
                    "version": "1.6.5-ios",
                    "accessMode": "local",
                    "platform": "ios",
                ])
            case ("/api/ui/status", "GET"):
                resolve(call, 200, TurkifyUiVault.statusJson(), nil)
            case ("/api/ui/unlock", "POST"):
                let payload = TurkifySupport.parseObject(body)
                let key = payload["keyBase64"] as? String ?? ""
                do {
                    let path = try TurkifyUiVault.unlock(keyBase64: key)
                    DispatchQueue.main.async { [weak self] in
                        self?.bridge?.setServerBasePath(path)
                    }
                    resolveJson(call, 200, ["ok": true])
                } catch TurkifyUiCrypto.CryptoError.wrongPassword {
                    resolveJson(call, 403, TurkifySupport.jsonError("Şifre yanlış."))
                } catch {
                    resolveJson(call, 400, TurkifySupport.jsonError(error.localizedDescription))
                }
            case ("/api/system-insets", "GET"):
                systemInsets(call)
            case ("/api/suggest", "GET"):
                // Fires on nearly every keystroke; off the serial queue so a
                // slow answer never holds up search or library calls.
                // The lazy service is resolved here, on the work queue.
                let service = searchService
                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                    guard let self = self else { return }
                    let result = service.suggest(url)
                    self.resolve(call, result.status, result.body, nil)
                }
            case ("/api/library", "GET"):
                resolveJson(call, 200, TurkifyStorage.shared.readLibraryResponse())
            case ("/api/library", "PUT"):
                resolveJson(call, 200, try TurkifyStorage.shared.writeLibrary(body))
            case ("/api/media/list", "GET"):
                let tracks = TurkifyStorage.shared.listTracks()
                resolve(call, 200, TurkifySupport.jsonString(tracks), nil)
            case ("/api/media/delete", "POST"):
                let payload = TurkifySupport.parseObject(body)
                let deleted = try TurkifyStorage.shared.deleteTrack(payload["fileName"] as? String ?? "")
                if deleted {
                    resolveJson(call, 200, ["deleted": true])
                } else {
                    resolveJson(call, 404, TurkifySupport.jsonError("Dosya bulunamadı."))
                }
            case ("/api/data/delete", "POST"):
                deleteAppData(call)
            case ("/api/media/save", "POST"):
                try mediaSave(call, requestUrl: url, data: bodyData)
            case ("/api/download", "GET"):
                downloadProgress(call, requestUrl: url)
            case ("/api/download", "POST"):
                startDownload(call, body)
            case ("/api/download/cancel", "POST"):
                resolveJson(call, 200, ["cancelled": cancelDownloads(body)])
            case ("/api/devices", "PUT"):
                _ = try TurkifyDeviceStore.shared.write(body)
                devicesGet(call)
            case ("/api/transfer", "GET"):
                let job = TurkifyTransfer.current()
                resolveJson(call, 200, ["job": job?.toJson() ?? NSNull()])
            case ("/api/transfer", "POST"):
                transferPost(call, body)
            case ("/api/codec-migration", "GET"):
                migrationGet(call)
            case ("/api/codec-migration", "POST"):
                migrationPost(call, body)
            case ("/api/lan-server", "GET"):
                resolveJson(call, 200, TurkifyLanServer.shared.status())
            case ("/api/lan-server", "POST"):
                lanServer(call, body)
            case ("/api/device-keys", "PUT"):
                // The desktop stages keys in server memory; the phone has no
                // server to stage into, so its own bundle is written to disk
                // through the very gate a pulled bundle passes.
                stageSettings(call, body)
            case ("/api/device-keys", "GET"):
                // "?pulled=1" asks what another device gave this phone, and
                // only the pulled slot may answer it - the phone's own staged
                // snapshot coming back is what stopped a transfer's keys,
                // remixes and play counts from ever being adopted. Anything
                // else is the phone's own offer, falling back to what it
                // received so a bundle can be passed along.
                let wantsPulled = !Self.queryValue(url, "pulled").isEmpty
                let pulled = TurkifyStorage.shared.readSharedSettings()
                let staged = TurkifyStorage.shared.readStagedSettings()
                let bundle = wantsPulled ? pulled : (staged ?? pulled)
                resolveJson(call, 200, ["bundle": bundle ?? NSNull()])
            case ("/api/audio-output", "GET"):
                audioOutput(call)
            case ("/api/playback/state", "POST"):
                playbackState(call, body)
            default:
                resolveJson(call, 501, TurkifySupport.jsonError("Bu özellik iOS paketine henüz bağlanmadı."))
            }
        } catch TurkifyError.invalidBody {
            resolveJson(call, 400, TurkifySupport.jsonError("Geçersiz istek gövdesi."))
        } catch let error as NSError where error.domain == NSCocoaErrorDomain {
            resolveJson(call, 500, TurkifySupport.jsonError("iOS işlemi başarısız: \(error.localizedDescription)"))
        } catch {
            resolveJson(call, 500, TurkifySupport.jsonError("iOS işlemi başarısız: \(error.localizedDescription)"))
        }
    }

    /// The routes whose handlers block on the network or on a Python run.
    /// Everything else stays on the serial work queue, where its lazy services
    /// and storage locks are safe.
    private static func isNetworkRoute(_ route: String, method: String) -> Bool {
        switch (route, method) {
        case ("/api/search", "GET"),
             ("/api/youtube/link", "GET"),
             ("/api/instagram/link", "GET"),
             ("/api/youtube/trending", "GET"),
             ("/api/format", "GET"),
             ("/api/devices", "GET"),
             ("/api/stream/resolve", "GET"),
             ("/api/spotify/similar", "GET"),
             ("/api/wrapped/audio-twin", "POST"),
             ("/api/youtube/verify", "POST"),
             ("/api/spotify/playlist", "POST"),
             ("/api/youtube/playlist", "POST"),
             ("/api/update/status", "GET"),
             ("/api/update/open", "POST"):
            return true
        default:
            return false
        }
    }

    /// BUG-6-A9-03: the network half of `dispatch`, run on a global queue.
    private func dispatchNetwork(_ call: CAPPluginCall, route: String, url: String,
                                 method: String, body: String?, headers: JSObject,
                                 search: TurkifySearchService, verify: TurkifyVerify) {
        switch (route, method) {
        case ("/api/search", "GET"):
            let result = search.search(url, headers)
            resolve(call, result.status, result.body, nil)
        case ("/api/youtube/link", "GET"):
            let result = search.youtubeLink(url, headers)
            resolve(call, result.status, result.body, nil)
        case ("/api/instagram/link", "GET"):
            let result = search.instagramLink(url)
            resolve(call, result.status, result.body, nil)
        case ("/api/youtube/trending", "GET"):
            let result = search.trending(url)
            resolve(call, result.status, result.body, nil)
        case ("/api/format", "GET"):
            formatProbe(call, requestUrl: url)
        case ("/api/devices", "GET"):
            devicesGet(call)
        case ("/api/stream/resolve", "GET"):
            streamResolve(call, requestUrl: url)
        case ("/api/spotify/similar", "GET"):
            similarRoute(call, requestUrl: url)
        case ("/api/wrapped/audio-twin", "POST"):
            switch TurkifyPython.shared.wrappedAudioTwin(rawJson: body ?? "{}") {
            case .ok(let json):
                resolveJson(call, 200, TurkifySupport.parseObject(json))
            case .failed(let message):
                resolveJson(call, 502, TurkifySupport.jsonError(message))
            }
        case ("/api/youtube/verify", "POST"):
            resolve(call, 200, verify.verifyYoutube(body),
                    ["Content-Type": "application/x-ndjson; charset=utf-8"])
        case ("/api/spotify/playlist", "POST"):
            playlistRoute(call, body, youtube: false)
        case ("/api/youtube/playlist", "POST"):
            playlistRoute(call, body, youtube: true)
        case ("/api/update/status", "GET"):
            updateStatus(call)
        case ("/api/update/open", "POST"):
            openUpdate(call)
        default:
            resolveJson(call, 501, TurkifySupport.jsonError("Bu özellik iOS paketine henüz bağlanmadı."))
        }
    }

    // MARK: - Update check

    /// Reads the official ios.json feed. There is no install route: the page
    /// gets `supported: false` and the release URL to open instead.
    private func updateStatus(_ call: CAPPluginCall) {
        do {
            resolveJson(call, 200, try TurkifyUpdater.status())
        } catch {
            resolveJson(call, 502, TurkifySupport.jsonError(error.localizedDescription))
        }
    }

    /// User-initiated only: opens the official release page in Safari.
    /// Nothing is downloaded or installed.
    private func openUpdate(_ call: CAPPluginCall) {
        let requested = TurkifySupport.parseObject(body)["url"] as? String
        do {
            resolveJson(call, 200, try TurkifyUpdater.openRelease(requested))
        } catch {
            resolveJson(call, 502, TurkifySupport.jsonError(error.localizedDescription))
        }
    }

    // MARK: - Routes

    /// Known devices with fresh reachability. The phone is never one of the
    /// entries (it does not serve anyone), so nothing is marked "current".
    private func devicesGet(_ call: CAPPluginCall) {
        let devices = TurkifyDeviceStore.shared.read()
        let mainUrl = TurkifyDeviceStore.shared.readMainUrl()

        let group = DispatchGroup()
        let resultLock = NSLock()
        var statuses = [Bool](repeating: false, count: devices.count)

        for (index, device) in devices.enumerated() {
            group.enter()
            DispatchQueue.global(qos: .userInitiated).async {
                let online = TurkifyTransfer.probe(device.url)
                resultLock.lock()
                statuses[index] = online
                resultLock.unlock()
                group.leave()
            }
        }
        _ = group.wait(timeout: .now() + 5)

        var array: [[String: Any]] = []
        for (index, device) in devices.enumerated() {
            resultLock.lock()
            let online = statuses[index]
            resultLock.unlock()
            array.append([
                "id": device.id,
                "name": device.name,
                "url": device.url,
                "hasToken": device.hasToken(),
                "status": online ? "online" : "offline",
                "current": false,
                "main": device.url == mainUrl,
            ])
        }
        resolveJson(call, 200, ["devices": array, "origin": ""])
    }

    /**
     * Starts pulling from a paired device, mirrors the running job back, or
     * cancels - the same contract as the desktop's /api/transfer.
     */
    private func transferPost(_ call: CAPPluginCall, _ body: String?) {
        let payload = TurkifySupport.parseObject(body)

        if payload["cancel"] as? Bool == true {
            TurkifyTransfer.cancelCurrent()
            resolveJson(call, 200, ["job": TurkifyTransfer.current()?.toJson() ?? NSNull()])
            return
        }

        if let existing = TurkifyTransfer.current(), existing.state == "running" {
            resolveJson(call, 200, ["job": existing.toJson()])
            return
        }

        let url = payload["url"] as? String ?? ""
        guard let device = TurkifyDeviceStore.shared.read().first(where: { $0.url == url }) else {
            resolveJson(call, 400, TurkifySupport.jsonError("Cihaz listede yok."))
            return
        }
        guard let token = device.token else {
            resolveJson(call, 400, TurkifySupport.jsonError(
                "Bu cihazın eşleşme anahtarı yok. Cihazı eşleşme adresiyle yeniden ekle."))
            return
        }
        let job = TurkifyTransfer.start(
            id: UUID().uuidString, deviceUrl: device.url, token: token,
            storage: TurkifyStorage.shared)
        resolveJson(call, 200, ["job": job.toJson()])
    }

    /// The current audio output device, so the now-playing view can name it.
    private func audioOutput(_ call: CAPPluginCall) {
        let route = AVAudioSession.sharedInstance().currentRoute
        var name: Any = NSNull()
        var type = "speaker"
        if let output = route.outputs.first {
            let portName = output.portName.trimmingCharacters(in: .whitespacesAndNewlines)
            switch output.portType {
            case .bluetoothA2DP, .bluetoothHFP, .bluetoothLE:
                name = portName.isEmpty ? "Bluetooth" : portName
                type = "bluetooth"
            case .headphones, .lineOut:
                name = portName.isEmpty ? "Kulaklık" : portName
                type = "wired"
            case .usbAudio:
                name = portName.isEmpty ? "USB" : portName
                type = "usb"
            default:
                break
            }
        }
        resolveJson(call, 200, ["name": name, "type": type])
    }

    /// Play-state signal from the web player: keeps the audio session and
    /// the lock-screen card alive, exactly what Android's foreground service
    /// is for.
    private func playbackState(_ call: CAPPluginCall, _ body: String?) {
        let payload = TurkifySupport.parseObject(body)
        TurkifyNowPlaying.shared.apply(payload)
        resolveJson(call, 200, ["ok": true])
    }

    /**
     * The home-indicator strip at the bottom of the screen, in points.
     *
     * The page pads its player bar by this so the bar never sits under the
     * indicator. Android measures its navigation bar the same way; on iOS the
     * safe-area inset already is that number.
     */
    private func systemInsets(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let bottom = self.bridge?.webView?.safeAreaInsets.bottom ?? 0
            self.resolveJson(call, 200, [
                "navigationBottom": Double(bottom),
                "navigationBarHeight": Double(bottom),
            ])
        }
    }

    /// This phone's keys, audio settings and history, ready for another device
    /// to pull. The staged slot, never the pulled one: this phone's own
    /// snapshot must not erase what a transfer brought it.
    private func stageSettings(_ call: CAPPluginCall, _ body: String?) {
        let state = TurkifySupport.parseObject(body)["state"] as? [String: Any] ?? [:]
        let cleaned = TurkifyTransfer.cleanSharedBundle(state)
        guard !cleaned.isEmpty else {
            resolveJson(call, 400, TurkifySupport.jsonError("Paylaşılacak geçerli anahtar ya da ayar yok."))
            return
        }
        do {
            try TurkifyStorage.shared.writeStagedSettings(cleaned)
            resolveJson(call, 200, ["staged": true])
        } catch {
            resolveJson(call, 500, TurkifySupport.jsonError("Ayar kaydedilemedi."))
        }
    }

    // MARK: - Codec migration

    /**
     * Format migration status and actions. Same contract as the desktop route
     * (GET `{job}`, POST `{action}`), so the settings hook works unchanged;
     * only opus is refused, with the message downloads use.
     */
    private func migrationGet(_ call: CAPPluginCall) {
        do {
            let job = try TurkifyMigration.shared.status(storage: TurkifyStorage.shared)
            resolveJson(call, 200, ["job": job.map(TurkifyMigration.statusView) ?? NSNull()])
        } catch {
            resolveJson(call, 409, TurkifySupport.jsonError(Self.migrationMessage(error)))
        }
    }

    private func migrationPost(_ call: CAPPluginCall, _ body: String?) {
        let payload = TurkifySupport.parseObject(body)
        let action = payload["action"] as? String ?? ""
        do {
            switch action {
            case "start":
                let format = payload["format"] as? String ?? ""
                guard format == "aac" || format == "opus" else {
                    resolveJson(call, 400, TurkifySupport.jsonError("Geçersiz ses formatı."))
                    return
                }
                let job = try TurkifyMigration.shared.start(format: format, storage: TurkifyStorage.shared)
                resolveJson(call, 202, ["job": TurkifyMigration.statusView(job)])
            case "retry":
                let job = try TurkifyMigration.shared.retry(
                    id: payload["id"] as? String ?? "", storage: TurkifyStorage.shared)
                resolveJson(call, 202, ["job": TurkifyMigration.statusView(job)])
            case "dismiss":
                try TurkifyMigration.shared.dismiss(
                    id: payload["id"] as? String ?? "", storage: TurkifyStorage.shared)
                resolveJson(call, 200, ["job": NSNull()])
            default:
                resolveJson(call, 400, TurkifySupport.jsonError("Geçersiz dönüştürme işlemi."))
            }
        } catch let error as TurkifyMigration.MigrationError {
            switch error {
            case .invalidFormat(let message):
                resolveJson(call, 400, TurkifySupport.jsonError(message))
            case .conflict(let message), .badState(let message):
                resolveJson(call, 409, TurkifySupport.jsonError(message))
            }
        } catch {
            resolveJson(call, 409, TurkifySupport.jsonError(Self.migrationMessage(error)))
        }
    }

    private static func migrationMessage(_ error: Error) -> String {
        if case let TurkifyMigration.MigrationError.conflict(message) = error { return message }
        if case let TurkifyMigration.MigrationError.badState(message) = error { return message }
        if case let TurkifyMigration.MigrationError.invalidFormat(message) = error { return message }
        return "Format dönüştürme kaydı okunamadı."
    }

    // MARK: - Smart mix

    /// The artist's top tracks, then those of its five neighbours - the
    /// "similar" list the player offers while a song is playing. Python-backed,
    /// the same module Android calls. When Spotify knows too little about a
    /// YouTube phonk/slowed/cover upload, the playing video's own Mix fills the
    /// rest. A Spotify failure keeps its 502 and its real reason.
    private func similarRoute(_ call: CAPPluginCall, requestUrl: String) {
        let artist = String(Self.queryValue(requestUrl, "artist")
            .trimmingCharacters(in: .whitespaces).prefix(200))
        let title = String(Self.queryValue(requestUrl, "title")
            .trimmingCharacters(in: .whitespaces).prefix(200))
        let rawVideoId = Self.queryValue(requestUrl, "videoId")
            .trimmingCharacters(in: .whitespaces)
        let videoId = TurkifySearchService.isVideoId(rawVideoId) ? rawVideoId : ""
        guard !artist.isEmpty else {
            resolveJson(call, 200, ["results": [], "relatedArtists": []])
            return
        }
        let requested = Int(Self.queryValue(requestUrl, "limit")) ?? 0
        let limit = requested <= 0 ? 12 : min(requested, 30)
        guard TurkifyPython.shared.start() else {
            resolveJson(call, 502, [
                "results": [], "relatedArtists": [],
                "error": "Benzer parça motoru bu pakete gömülü değil.",
            ])
            return
        }
        switch TurkifyPython.shared.spotifySimilar(artist: artist, title: title, limit: limit) {
        case .ok(let json):
            var answer = TurkifySupport.parseObject(json)
            var results = answer["results"] as? [[String: Any]] ?? []
            let relatedArtists = (answer["relatedArtists"] as? [Any] ?? []).compactMap { $0 as? String }
            let failed = answer["error"] != nil
            if !failed && results.count < 3 && !videoId.isEmpty {
                let mix = searchService.youtubeMix(videoId, limit)
                results = searchService.mergeSimilarResults(
                    results, mix, seedVideoId: videoId, limit: limit)
            }
            answer["results"] = results
            answer["relatedArtists"] = relatedArtists
            resolveJson(call, failed ? 502 : 200, answer)
        case .failed(let message):
            resolveJson(call, 502, ["results": [], "relatedArtists": [], "error": message])
        }
    }

    // MARK: - LAN server

    /**
     * Turns phone-to-phone sharing on or off. The listener is opened first and
     * the settings screen renders whatever the server reports, so a port that
     * cannot be bound surfaces as an error on the switch instead of a state
     * that says on and serves nothing.
     *
     * iOS keeps the socket alive only while the app is in front: the platform
     * suspends a backgrounded app and closes its listeners, so a transfer has
     * to happen with both phones on this screen.
     */
    private func lanServer(_ call: CAPPluginCall, _ body: String?) {
        let wanted = TurkifySupport.parseObject(body)["enabled"] as? Bool ?? false
        do {
            let status = try TurkifyLanServer.shared.setEnabled(wanted, storage: TurkifyStorage.shared)
            resolveJson(call, 200, status)
        } catch {
            resolveJson(call, 503, TurkifySupport.jsonError(
                "Paylaşım açılamadı: \(error.localizedDescription)"))
        }
    }

    // MARK: - Downloader

    /**
     * Runs the shared Python downloader off the work queue.
     *
     * The work queue is serial and a download takes seconds, so it goes to a
     * global queue and answers the call when it lands - the same shape as the
     * Android build, where Chaquopy runs it on its own thread.
     */
    private func startDownload(_ call: CAPPluginCall, _ body: String?) {
        let payload = TurkifySupport.parseObject(body)
        let progressId = payload["progressId"] as? String ?? UUID().uuidString
        let source = payload["source"] as? String ?? ""
        let title = payload["title"] as? String ?? "Downloaded track"
        let format = payload["format"] as? String ?? "aac"

        guard format == "aac" || format == "opus" else {
            resolveJson(call, 422, [
                "code": "FORMAT_UNAVAILABLE",
                "error": "iOS paketi yalnızca AAC/M4A veya Opus indirebilir.",
            ])
            return
        }
        // A video podcast picks a quality: audio only, or a video capped at a
        // height, whose picture and sound TurkifyVideoMerger joins into one file.
        var videoHeight = 0
        if payload["mode"] as? String == "video" {
            videoHeight = Int(payload["quality"] as? String ?? "") ?? 0
            guard [144, 360, 480, 720, 1080].contains(videoHeight) else {
                resolveJson(call, 400, TurkifySupport.jsonError("Geçersiz video kalitesi."))
                return
            }
        }
        guard TurkifyPython.shared.start() else {
            resolveJson(call, 503, [
                "code": "DOWNLOADER_UNAVAILABLE",
                "error": "İndirici bu pakete gömülü değil.",
            ])
            return
        }

        let directory = TurkifyStorage.shared.musicDirectory.path
        let progressPath = FileManager.default.temporaryDirectory
            .appendingPathComponent("turkify-dl-\(progressId)").path
        try? FileManager.default.removeItem(atPath: progressPath)
        try? FileManager.default.removeItem(atPath: progressPath + ".cancel")

        downloadLock.lock()
        downloadProgressPaths[progressId] = progressPath
        downloadCancelled.remove(progressId)
        downloadLock.unlock()

        let backgroundGrace = TurkifyBackgroundGrace(name: "Turkify download")
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { backgroundGrace.end(); return }
            let cachedTarget: String?
            if source == "youtube", let videoId = payload["videoId"] as? String,
               videoId.range(of: "^[A-Za-z0-9_-]{6,20}$", options: .regularExpression) != nil {
                cachedTarget = "https://www.youtube.com/watch?v=\(videoId)"
            } else if source == "instagram", let parsed = TurkifySearchService.parseInstagramUrl(payload["instagramUrl"] as? String ?? "") {
                cachedTarget = parsed.canonicalUrl
            } else {
                cachedTarget = nil
            }
            let fromCache = cachedTarget.map {
                TurkifyPython.shared.downloadFromCache(url: $0, format: format, directory: directory)
            } ?? false
            TurkifyDownloadGate.shared.acquire(
                codec: payload["priority"] as? String == "codec", fromCache: fromCache)
            defer {
                TurkifyDownloadGate.shared.release()
                backgroundGrace.end()
            }
            var outcome = self.runDownloader(
                payload: payload, source: source, title: title, format: format,
                directory: directory, progressPath: progressPath,
                videoHeight: videoHeight)

            // Joined while the id is alive, so the progress bar stays at its
            // last value instead of falling back to zero during the join.
            if case .ok(let json) = outcome, !self.isCancelled(progressId),
               let failure = self.joinVideoParts(json) {
                outcome = .failed(failure)
            }

            // Checked before the id is dropped: a cancel that arrived while the
            // downloader was finishing still counts.
            let cancelled = self.isCancelled(progressId)
            self.finishDownload(progressId)

            if cancelled {
                if case .ok(let json) = outcome { self.discardDownload(json) }
                self.resolveJson(call, 499, TurkifySupport.jsonError("İndirme iptal edildi."))
                return
            }
            switch outcome {
            case .failed(let message):
                if message.range(of: "429|too many requests|not a bot|sign in to confirm", options: [.regularExpression, .caseInsensitive]) != nil {
                    TurkifyDownloadGate.shared.pauseForEnforcement()
                }
                self.resolveJson(call, 502, TurkifySupport.jsonError(message))
            case .ok(let json):
                self.finishDownloadWithFile(call, json: json, payload: payload, title: title)
            }
        }
    }

    /// Picks the downloader call the payload asks for.
    private func runDownloader(payload: [String: Any], source: String, title: String,
                               format: String, directory: String,
                               progressPath: String, videoHeight: Int) -> TurkifyPython.Outcome {
        if source == "youtube" {
            let videoId = payload["videoId"] as? String ?? ""
            guard videoId.range(of: "^[A-Za-z0-9_-]{6,20}$", options: .regularExpression) != nil else {
                return .failed("Geçersiz YouTube video kimliği.")
            }
            return TurkifyPython.shared.downloadAudio(
                url: "https://www.youtube.com/watch?v=\(videoId)",
                title: title, directory: directory,
                progressPath: progressPath, format: format,
                videoHeight: videoHeight)
        }
        if source == "spotify" {
            let artist = payload["artist"] as? String ?? ""
            let expectedDuration = Self.durationSeconds(payload["duration"] as? String)
            if let matched = TurkifySearchService().matchVideoId(title: title, artist: artist, expectedDuration: expectedDuration) {
                return TurkifyPython.shared.downloadAudio(
                    url: "https://www.youtube.com/watch?v=\(matched)",
                    title: title, directory: directory,
                    progressPath: progressPath, format: format,
                    videoHeight: videoHeight)
            }
            let query = "\(title) \(artist)".trimmingCharacters(in: .whitespaces)
            return TurkifyPython.shared.downloadSearch(
                query: query, title: title, directory: directory,
                progressPath: progressPath, format: format,
                expectedDuration: expectedDuration,
                videoHeight: videoHeight)
        }
        if source == "instagram" {
            // Only the canonical URL the parser rebuilt reaches the downloader:
            // whatever `instagramUrl` carried, the host and path are re-derived.
            let raw = payload["instagramUrl"] as? String ?? ""
            guard let parsed = TurkifySearchService.parseInstagramUrl(raw) else {
                return .failed("Geçersiz Instagram bağlantısı.")
            }
            return TurkifyPython.shared.downloadAudio(
                url: parsed.canonicalUrl, title: title, directory: directory,
                progressPath: progressPath, format: format,
                videoHeight: videoHeight)
        }
        return .failed("Desteklenmeyen müzik kaynağı.")
    }

    /// The picture and sound files a video still has to be joined from.
    private func videoParts(_ result: [String: Any]) -> [URL] {
        ["mergeVideo", "mergeAudio"].compactMap { key in
            (result[key] as? String).map { URL(fileURLWithPath: $0) }
        }
    }

    /// Nil when there was nothing to join or it worked, otherwise why it did not.
    private func joinVideoParts(_ json: String) -> String? {
        let result = TurkifySupport.parseObject(json)
        let parts = videoParts(result)
        guard parts.count == 2, let output = result["path"] as? String else { return nil }
        let failure = TurkifyVideoMerger.merge(
            video: parts[0], audio: parts[1], output: URL(fileURLWithPath: output))
        parts.forEach { try? FileManager.default.removeItem(at: $0) }
        return failure.map { "Video ve ses birleştirilemedi: \($0)" }
    }

    /// Removes what a download cancelled at the last moment had already written.
    private func discardDownload(_ json: String) {
        let result = TurkifySupport.parseObject(json)
        var files = videoParts(result)
        if let path = result["path"] as? String { files.append(URL(fileURLWithPath: path)) }
        files.forEach { try? FileManager.default.removeItem(at: $0) }
    }

    /**
     * The downloader returned a file: keep its cover and write the metadata
     * record, then answer the way the Android build does - the headers carry
     * everything the page needs to list the track.
     */
    private func finishDownloadWithFile(_ call: CAPPluginCall, json: String,
                                        payload: [String: Any], title: String) {
        let result = TurkifySupport.parseObject(json)
        guard let safeName = TurkifySupport.safeAudioFileName(result["fileName"] as? String),
              let audio = TurkifyStorage.shared.safeChild(safeName),
              FileManager.default.fileExists(atPath: audio.path) else {
            resolveJson(call, 502, TurkifySupport.jsonError("İndirilen dosya bulunamadı."))
            return
        }

        let libraryId = UUID().uuidString
        var coverFile: String?
        do {
            let stem = String(safeName[..<(safeName.lastIndex(of: ".") ?? safeName.endIndex)])
            coverFile = saveCover(payload["cover"] as? String ?? "", stem: stem, libraryId: libraryId)
            try TurkifyStorage.shared.saveTrackMetadata(safeName, payload, coverFile, libraryId)
            // BUG #150: Exclude downloaded audio and cover from iCloud backup
            TurkifyStorage.excludeFromBackup(audio)
            if let coverFile = coverFile, let cover = TurkifyStorage.shared.safeChild(coverFile) {
                TurkifyStorage.excludeFromBackup(cover)
            }
        } catch {
            // Audio without its record would list as a nameless track; drop the
            // file (and cover) and report the failure instead.
            try? FileManager.default.removeItem(at: audio)
            if let coverFile = coverFile, let cover = TurkifyStorage.shared.safeChild(coverFile) {
                try? FileManager.default.removeItem(at: cover)
            }
            resolveJson(call, 500, TurkifySupport.jsonError("Kayıt yazılamadı: \(error.localizedDescription)"))
            return
        }

        let size = (try? FileManager.default.attributesOfItem(atPath: audio.path)[.size] as? Int) ?? 0
        let lower = safeName.lowercased()
        let videoMode = payload["mode"] as? String == "video"
        let contentType: String
        if lower.hasSuffix(".mp4") || lower.hasSuffix(".m4v") { contentType = "video/mp4" }
        else if lower.hasSuffix(".webm") { contentType = videoMode ? "video/webm" : "audio/webm" }
        else if lower.hasSuffix(".mkv") { contentType = "video/x-matroska" }
        else if lower.hasSuffix(".mov") { contentType = "video/quicktime" }
        else if lower.hasSuffix(".3gp") { contentType = "video/3gpp" }
        else { contentType = "audio/mp4" }
        var headers: [String: String] = [
            "Content-Type": contentType,
            "Content-Length": String(size),
            "X-Saved-File": Self.urlEncode(safeName),
            "X-Library-Id": libraryId,
            "X-Native-Path": Self.urlEncode(audio.path),
            "X-Track-Title": Self.urlEncode(title),
            "X-Track-Artist": Self.urlEncode(payload["artist"] as? String ?? ""),
            "X-Track-Album": Self.urlEncode(payload["album"] as? String ?? ""),
        ]
        if let cover = payload["cover"] as? String, !cover.isEmpty {
            headers["X-Track-Cover"] = Self.urlEncode(cover)
        }
        if let coverFile = coverFile, let cover = TurkifyStorage.shared.safeChild(coverFile) {
            headers["X-Cover-Native-Path"] = Self.urlEncode(cover.path)
        }
        resolve(call, 200, "", headers)
    }

    /// The percentage the Python side last wrote for this download.
    private func downloadProgress(_ call: CAPPluginCall, requestUrl: String) {
        let progressId = Self.queryValue(requestUrl, "id")
        downloadLock.lock()
        let path = downloadProgressPaths[progressId]
        downloadLock.unlock()

        var percent = 0
        if let path = path,
           let text = try? String(contentsOfFile: path, encoding: .utf8),
           let value = Int(text.trimmingCharacters(in: .whitespacesAndNewlines)) {
            percent = max(0, min(99, value))
        }
        resolveJson(call, 200, ["percent": percent, "phase": "downloading"])
    }

    /// Mobile "Verileri sil": cancels downloads, clears the now-playing card and
    /// wipes app-owned media/state plus pairings. Nothing outside the app
    /// sandbox is touched.
    private func deleteAppData(_ call: CAPPluginCall) {
        _ = cancelAllDownloads()
        TurkifyNowPlaying.shared.apply([:])
        do {
            let result = try TurkifyStorage.shared.clearAppManagedData()
            try TurkifyDeviceStore.shared.clear()
            resolveJson(call, 200, result)
        } catch {
            resolveJson(call, 500, TurkifySupport.jsonError(
                "Veriler silinemedi: \(error.localizedDescription)"))
        }
    }

    private func cancelAllDownloads() -> Int {
        downloadLock.lock()
        defer { downloadLock.unlock() }
        var cancelled = 0
        for (id, path) in downloadProgressPaths {
            guard id.range(of: "^[A-Za-z0-9-]{1,80}$", options: .regularExpression) != nil else {
                continue
            }
            downloadCancelled.insert(id)
            FileManager.default.createFile(atPath: path + ".cancel", contents: Data())
            cancelled += 1
        }
        return cancelled
    }

    /**
     * Marks downloads as cancelled. The downloader asks at every progress step
     * and stops there, so the cancel lands on the next chunk rather than being
     * acknowledged and ignored.
     */
    private func cancelDownloads(_ body: String?) -> Int {
        let request = TurkifySupport.parseObject(body)
        var ids: [String] = []
        if let many = request["progressIds"] as? [Any] {
            ids.append(contentsOf: many.compactMap { $0 as? String })
        }
        if let one = request["progressId"] as? String, !one.isEmpty { ids.append(one) }

        var cancelled = 0
        downloadLock.lock()
        for id in ids where id.range(of: "^[A-Za-z0-9-]{1,80}$", options: .regularExpression) != nil {
            downloadCancelled.insert(id)
            if let path = downloadProgressPaths[id] {
                FileManager.default.createFile(atPath: path + ".cancel", contents: Data())
                cancelled += 1
            }
        }
        downloadLock.unlock()
        return cancelled
    }

    private func finishDownload(_ progressId: String) {
        downloadLock.lock()
        let path = downloadProgressPaths.removeValue(forKey: progressId)
        downloadCancelled.remove(progressId)
        downloadLock.unlock()
        // BUG-6-A9-05: the progress and cancel files are per-download scratch;
        // nothing removes them once the id is dropped, so they pile up in tmp.
        if let path = path {
            try? FileManager.default.removeItem(atPath: path)
            try? FileManager.default.removeItem(atPath: path + ".cancel")
        }
    }

    private func isCancelled(_ progressId: String) -> Bool {
        downloadLock.lock()
        defer { downloadLock.unlock() }
        return downloadCancelled.contains(progressId)
    }

    // MARK: - Codec badge

    /// What the chosen stream really arrives as. The same yt-dlp match the
    /// downloader uses, so the badge shows what the user would actually get.
    private func formatProbe(_ call: CAPPluginCall, requestUrl: String) {
        let format = Self.queryValue(requestUrl, "format")
        guard format == "aac" || format == "opus" else {
            resolveJson(call, 400, TurkifySupport.jsonError("Geçersiz ses formatı."))
            return
        }
        let videoId = Self.queryValue(requestUrl, "v").trimmingCharacters(in: .whitespaces)
        let instagramUrl = Self.queryValue(requestUrl, "instagramUrl").trimmingCharacters(in: .whitespaces)
        let query = Self.queryValue(requestUrl, "q").trimmingCharacters(in: .whitespaces)
        guard !instagramUrl.isEmpty || !videoId.isEmpty || (query.count >= 2 && query.count <= 200) else {
            resolveJson(call, 400, TurkifySupport.jsonError("Kaynak belirtilmedi."))
            return
        }
        let instagram = instagramUrl.isEmpty ? nil : TurkifySearchService.parseInstagramUrl(instagramUrl)
        if !instagramUrl.isEmpty && instagram == nil {
            resolveJson(call, 400, TurkifySupport.jsonError("Geçersiz Instagram bağlantısı."))
            return
        }
        guard TurkifyPython.shared.start() else {
            resolveJson(call, 502, TurkifySupport.jsonError("Format bilgisi alınamadı."))
            return
        }

        let source: String
        let value: String
        if let instagram = instagram {
            source = "instagram"
            value = instagram.canonicalUrl
        } else if videoId.isEmpty {
            source = "spotify"
            value = query
        } else {
            source = "youtube"
            value = videoId
        }
        let expectedDuration = Self.durationSeconds(Self.queryValue(requestUrl, "duration"))
        switch TurkifyPython.shared.probeFormat(
            source: source, value: value, format: format, expectedDuration: expectedDuration) {
        case .ok(let json) where json != "null":
            resolve(call, 200, json, nil)
        case .ok:
            // The downloader answers "null" when nothing matches the format;
            // that is the badge staying off, not a server failure.
            resolveJson(call, 502, TurkifySupport.jsonError("Format bilgisi alınamadı."))
        case .failed:
            resolveJson(call, 502, TurkifySupport.jsonError("Format bilgisi alınamadı."))
        }
    }

    // MARK: - Playlist import

    private func playlistRoute(_ call: CAPPluginCall, _ body: String?, youtube: Bool) {
        guard TurkifyPython.shared.start() else {
            resolveJson(call, 501, [
                "code": "UNSUPPORTED_ON_IOS",
                "error": "Playlist aktarma bu pakete gömülü değil.",
            ])
            return
        }
        let url = Self.playlistUrl(body)
        guard !url.isEmpty else {
            resolveJson(call, 400, TurkifySupport.jsonError("Playlist bağlantısı gerekli."))
            return
        }
        let outcome = youtube
            ? TurkifyPython.shared.youtubePlaylist(url: url, podcast: Self.playlistPodcast(body))
            : TurkifyPython.shared.spotifyPlaylist(url: url)
        switch outcome {
        case .ok(let json):
            resolve(call, 200, json, nil)
        case .failed(let message):
            resolveJson(call, 502, TurkifySupport.jsonError(message))
        }
    }

    /// The playlist address from the request body, under either key the page
    /// has used for it.
    private static func playlistUrl(_ body: String?) -> String {
        let payload = TurkifySupport.parseObject(body)
        for key in ["url", "playlistUrl", "link"] {
            if let value = payload[key] as? String,
               !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return value.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return ""
    }

    /// Whether the import should tag its tracks as videos instead of music.
    private static func playlistPodcast(_ body: String?) -> Bool {
        TurkifySupport.parseObject(body)["podcast"] as? Bool ?? false
    }

    // MARK: - Stream resolution

    /**
     * Resolves a stream address ahead of the element asking for it, so the
     * bytes start flowing at once instead of after a yt-dlp run. The resolved
     * address is cached for the scheme handler, which is what actually serves
     * the audio - the bridge cannot hand bytes to an `<audio>` element.
     */
    private func streamResolve(_ call: CAPPluginCall, requestUrl: String) {
        guard let query = requestUrl.split(separator: "?", maxSplits: 1).last.map(String.init) else {
            resolveJson(call, 400, TurkifySupport.jsonError("Geçersiz akış isteği."))
            return
        }
        guard TurkifyPython.shared.start() else {
            resolveJson(call, 502, TurkifySupport.jsonError("Akış çözücü bu pakete gömülü değil."))
            return
        }
        let videoId = Self.queryValue(requestUrl, "v").trimmingCharacters(in: .whitespaces)
        let instagramUrl = Self.queryValue(requestUrl, "instagramUrl").trimmingCharacters(in: .whitespaces)
        let queryText = Self.queryValue(requestUrl, "q").trimmingCharacters(in: .whitespaces)
        let format = Self.queryValue(requestUrl, "format")
        let instagram = instagramUrl.isEmpty ? nil : TurkifySearchService.parseInstagramUrl(instagramUrl)
        if !instagramUrl.isEmpty && instagram == nil {
            resolveJson(call, 400, TurkifySupport.jsonError("Geçersiz Instagram bağlantısı."))
            return
        }
        let source: String
        let value: String
        if let instagram = instagram {
            source = "instagram"
            value = instagram.canonicalUrl
        } else if videoId.isEmpty {
            source = "spotify"
            value = queryText
        } else {
            source = "youtube"
            value = videoId
        }

        let outcome = TurkifyPython.shared.resolveStream(
            source: source, value: value,
            format: format.isEmpty ? "aac" : format,
            expectedDuration: Self.durationSeconds(Self.queryValue(requestUrl, "duration")),
            videoHeight: Int(Self.queryValue(requestUrl, "video")) ?? 0)
        switch outcome {
        case .failed(let message):
            resolveJson(call, 502, TurkifySupport.jsonError(message))
        case .ok(let json):
            let resolved = TurkifySupport.parseObject(json)
            guard let url = resolved["url"] as? String, !url.isEmpty else {
                resolveJson(call, 502, TurkifySupport.jsonError(resolved["error"] as? String ?? "Akış bulunamadı."))
                return
            }
            // BUG-6-A9-01: the resolver's headers ride along with the address,
            // so the scheme handler can replay them on the upstream request.
            var headers: [String: String] = [:]
            if let raw = resolved["headers"] as? [String: Any] {
                for (name, value) in raw {
                    if let text = value as? String, !text.isEmpty {
                        headers[name] = text
                    }
                }
            }
            TurkifyStreamCache.store(query, url: url, headers: headers)
            resolveJson(call, 200, ["ok": true])
        }
    }

    // MARK: - Small helpers

    /// Cover downloads get their own session so the redirect guard can refuse
    /// a hop that drops to plain http outside the trusted ranges; the shared
    /// session follows redirects without asking.
    private static let coverSession: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 12
        configuration.timeoutIntervalForResource = 30
        return URLSession(configuration: configuration,
                          delegate: CoverRedirectGuard(),
                          delegateQueue: nil)
    }()

    /// Downloads a cover next to its track. Only https, only images, capped
    /// at 5 MB; anything else leaves the track with the default artwork.
    ///
    /// BUG-6-A9-06: the name carries the track's library id, so two tracks
    /// whose audio names share a stem (song.m4a and song.mp3) no longer fight
    /// over one cover file.
    private func saveCover(_ coverUrl: String, stem: String, libraryId: String) -> String? {
        guard coverUrl.hasPrefix("https://"),
              let target = TurkifyStorage.shared.safeChild("\(stem)-\(libraryId).jpg"),
              let url = URL(string: coverUrl) else {
            return nil
        }
        var request = URLRequest(url: url)
        request.timeoutInterval = 12

        let semaphore = DispatchSemaphore(value: 0)
        let outcome = CoverOutcome()
        let task = TurkifyPlugin.coverSession.downloadTask(with: request) { location, response, _ in
            defer { semaphore.signal() }
            guard let location = location,
                  let status = (response as? HTTPURLResponse)?.statusCode,
                  (200..<300).contains(status),
                  let size = try? FileManager.default.attributesOfItem(atPath: location.path)[.size] as? Int,
                  size > 0, size <= 5 * 1024 * 1024 else { return }
            outcome.lock.lock()
            defer { outcome.lock.unlock() }
            guard !outcome.timedOut else { return }
            do {
                try? FileManager.default.removeItem(at: target)
                try FileManager.default.moveItem(at: location, to: target)
                outcome.written = true
            } catch {
                // A cover is decoration; a failure here must not fail the track.
            }
        }
        task.resume()
        if semaphore.wait(timeout: .now() + 15) == .timedOut {
            outcome.lock.lock()
            outcome.timedOut = true
            outcome.lock.unlock()
            task.cancel()
            return nil
        }
        outcome.lock.lock()
        let saved = outcome.written
        outcome.lock.unlock()
        return saved ? target.lastPathComponent : nil
    }

    /// Query parameter from a relative request path, percent-decoded.
    private static func queryValue(_ requestUrl: String, _ key: String) -> String {
        guard let mark = requestUrl.firstIndex(of: "?") else { return "" }
        let query = requestUrl[requestUrl.index(after: mark)...]
        for pair in query.split(separator: "&") {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard let name = parts.first.map(String.init) else { continue }
            let decodedName = name.removingPercentEncoding ?? name
            if decodedName == key {
                guard parts.count > 1 else { return "" }
                let raw = String(parts[1]).replacingOccurrences(of: "+", with: " ")
                return raw.removingPercentEncoding ?? raw
            }
        }
        return ""
    }

    private static func urlEncode(_ value: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    /// "3:45" or "1:02:33" to seconds; 0 when unreadable.
    private static func durationSeconds(_ value: String?) -> Int {
        guard let value = value, !value.isEmpty else { return 0 }
        var total = 0
        for part in value.split(separator: ":") {
            guard let number = Int(part) else { return 0 }
            total = total * 60 + number
        }
        return total
    }

    /// Writes a track picked on the phone into the `Musics` folder - the
    /// Swift twin of the desktop's /api/media/save. Same size cap, same
    /// same-name-same-size skip, same unique-name fallback.
    private static let maxUploadBytes = 1024 * 1024 * 1024
    private static let maxUploadChunks = 2048
    private static let uploadChunkLock = NSLock()
    private static var uploadNextChunk: [String: Int] = [:]

    /// Writes a locally picked audio or video file into the app's Musics folder.
    /// Supports both single-shot POSTs and sequential uploadId chunks.
    private func mediaSave(_ call: CAPPluginCall, requestUrl: String, data: Data?) throws {
        guard let url = URL(string: requestUrl),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let rawName = components.queryItems?.first(where: { $0.name == "name" })?.value?
                  .trimmingCharacters(in: .whitespacesAndNewlines),
              !rawName.isEmpty else {
            resolveJson(call, 400, TurkifySupport.jsonError("Dosya adı gerekli."))
            return
        }
        guard let dot = rawName.lastIndex(of: "."), dot != rawName.startIndex else {
            resolveJson(call, 400, TurkifySupport.jsonError("Desteklenmeyen dosya türü."))
            return
        }
        let ext = String(rawName[dot...]).lowercased()
        guard TurkifySupport.audioExtensions.contains(ext) else {
            resolveJson(call, 400, TurkifySupport.jsonError("Desteklenmeyen dosya türü."))
            return
        }
        guard let data = data, !data.isEmpty else {
            resolveJson(call, 400, TurkifySupport.jsonError("Dosya boş olamaz."))
            return
        }
        guard data.count <= Self.maxUploadBytes else {
            resolveJson(call, 413, TurkifySupport.jsonError("Dosya çok büyük."))
            return
        }

        let stem = sanitizeMusicFileName(String(rawName[..<dot]))
        let desired = "\(stem)\(ext)"
        let videoParam = components.queryItems?.first(where: { $0.name == "video" })?.value
        let isVideoHint = videoParam == "1" || TurkifySupport.videoByExtensionSet.contains(ext)
        let uploadId = components.queryItems?.first(where: { $0.name == "uploadId" })?.value?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        let staging: URL
        if !uploadId.isEmpty {
            guard uploadId.range(of: "^[a-zA-Z0-9_-]{4,64}$", options: .regularExpression) != nil else {
                resolveJson(call, 400, TurkifySupport.jsonError("Geçersiz yükleme kimliği."))
                return
            }
            guard let chunkIndex = Int(components.queryItems?.first(where: { $0.name == "chunkIndex" })?.value ?? ""),
                  let totalChunks = Int(components.queryItems?.first(where: { $0.name == "totalChunks" })?.value ?? ""),
                  totalChunks >= 1, totalChunks <= Self.maxUploadChunks,
                  chunkIndex >= 0, chunkIndex < totalChunks else {
                resolveJson(call, 400, TurkifySupport.jsonError("Geçersiz parça bilgisi."))
                return
            }
            let stagingDir = TurkifyStorage.shared.musicDirectory.appendingPathComponent(".upload-chunks", isDirectory: true)
            try FileManager.default.createDirectory(at: stagingDir, withIntermediateDirectories: true)
            let partUrl = stagingDir.appendingPathComponent("\(uploadId).part")

            var sequenceError = false
            Self.uploadChunkLock.lock()
            if chunkIndex == 0 {
                try? FileManager.default.removeItem(at: partUrl)
                Self.uploadNextChunk[uploadId] = 0
            }
            if Self.uploadNextChunk[uploadId] != chunkIndex {
                sequenceError = true
            }
            Self.uploadChunkLock.unlock()

            if sequenceError {
                resolveJson(call, 409, TurkifySupport.jsonError("Parça sırası uyuşmuyor."))
                return
            }

            let existingSize = (try? FileManager.default.attributesOfItem(atPath: partUrl.path)[.size] as? Int) ?? 0
            if existingSize + data.count > Self.maxUploadBytes {
                try? FileManager.default.removeItem(at: partUrl)
                Self.uploadChunkLock.lock()
                Self.uploadNextChunk.removeValue(forKey: uploadId)
                Self.uploadChunkLock.unlock()
                resolveJson(call, 413, TurkifySupport.jsonError("Dosya çok büyük."))
                return
            }

            if chunkIndex == 0 || !FileManager.default.fileExists(atPath: partUrl.path) {
                try data.write(to: partUrl, options: .atomic)
            } else {
                let handle = try FileHandle(forWritingTo: partUrl)
                defer { try? handle.close() }
                try handle.seekToEnd()
                try handle.write(contentsOf: data)
            }

            if chunkIndex + 1 < totalChunks {
                Self.uploadChunkLock.lock()
                Self.uploadNextChunk[uploadId] = chunkIndex + 1
                Self.uploadChunkLock.unlock()
                resolveJson(call, 200, ["saved": false, "skipped": false, "partial": true, "chunkIndex": chunkIndex])
                return
            }
            Self.uploadChunkLock.lock()
            Self.uploadNextChunk.removeValue(forKey: uploadId)
            Self.uploadChunkLock.unlock()
            staging = partUrl
        } else {
            staging = TurkifyStorage.shared.musicDirectory
                .appendingPathComponent(".\(desired).save-\(UUID().uuidString)")
            try data.write(to: staging, options: .atomic)
        }
        defer { try? FileManager.default.removeItem(at: staging) }
        let totalSize = (try? FileManager.default.attributesOfItem(atPath: staging.path)[.size] as? Int) ?? data.count
        var name = desired
        var index = 2
        for _ in 0..<502 {
            guard let candidate = TurkifyStorage.shared.safeChild(name) else { break }
            if FileManager.default.fileExists(atPath: candidate.path) {
                // Same name and same size: the track is already here.
                if name == desired,
                   let size = try? FileManager.default.attributesOfItem(atPath: candidate.path)[.size] as? Int,
                   size == totalSize {
                    resolveJson(call, 200, ["saved": false, "skipped": true, "name": desired])
                    return
                }
            } else {
                do {
                    try FileManager.default.moveItem(at: staging, to: candidate)
                    TurkifyStorage.excludeFromBackup(candidate)
                    if isVideoHint && !TurkifySupport.videoByExtensionSet.contains(ext) {
                        try? TurkifyStorage.shared.markUploadedVideo(fileName: name)
                    }
                    resolveJson(call, 200, ["saved": true, "skipped": false, "name": name])
                    return
                } catch {
                    // Taken by a concurrent save between the check and the move;
                    // anything else is a real failure and is reported as one.
                    if !FileManager.default.fileExists(atPath: candidate.path) { throw error }
                }
            }
            if index > 500 {
                name = "\(stem) (\(Int(Date().timeIntervalSince1970)))\(ext)"
            } else {
                name = "\(stem) (\(index))\(ext)"
                index += 1
            }
        }
        resolveJson(call, 500, TurkifySupport.jsonError("Klasöre yazılamadı."))
    }

    /// Strips characters that are invalid in file names (desktop parity).
    private func sanitizeMusicFileName(_ value: String) -> String {
        let invalid = CharacterSet(charactersIn: "\\/:*?\"<>|")
        let cleaned = value
            .components(separatedBy: invalid).joined(separator: " ")
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let sliced = String(cleaned.prefix(80)).trimmingCharacters(in: .whitespacesAndNewlines)
        return sliced.isEmpty ? "parca" : sliced
    }

    /// Case-insensitive header lookup on the bridge request's header object.
    private func headerValue(_ headers: JSObject, _ name: String) -> String? {
        for (key, value) in headers where key.lowercased() == name.lowercased() {
            return value as? String
        }
        return nil
    }

    // MARK: - Responses

    private func resolveJson(_ call: CAPPluginCall, _ status: Int, _ body: [String: Any]) {
        resolve(call, status, TurkifySupport.jsonString(body), nil)
    }

    private func resolve(_ call: CAPPluginCall, _ status: Int, _ body: String,
                         _ headers: [String: String]?) {
        var outputHeaders: JSObject = headers?.mapValues { $0 as JSValue } ?? [:]
        if outputHeaders["Content-Type"] == nil {
            outputHeaders["Content-Type"] = "application/json; charset=utf-8"
        }
        let response: JSObject = [
            "status": status,
            "body": body,
            "headers": outputHeaders,
        ]
        call.resolve(response)
    }
}

/// Resolved googlevideo addresses, keyed by the `/api/stream` query that asked
/// for them.
///
/// The bridge cannot hand bytes to an `<audio>` element, so the element asks
/// the `turkifystream://` scheme handler instead. Resolving ahead of that
/// request is what keeps the wait off the element: by the time it asks, the
/// address is already here.
enum TurkifyStreamCache {

    private static let lock = NSLock()
    private static let maxEntries = 256
    private static var entries: [String: (url: String, headers: [String: String], expires: Date)] = [:]

    /// Addresses expire the way YouTube's own signed URLs do; four hours is
    /// comfortably inside the shortest lifetime seen.
    static func store(_ key: String, url: String, headers: [String: String] = [:],
                      ttl: TimeInterval = 4 * 3600) {
        lock.lock()
        defer { lock.unlock() }
        let now = Date()
        entries[key] = (url, headers, now.addingTimeInterval(ttl))
        if entries.count > 64 {
            entries = entries.filter { $0.value.expires > now }
        }
        while entries.count > maxEntries {
            if let oldestKey = entries.min(by: { $0.value.expires < $1.value.expires })?.key {
                entries.removeValue(forKey: oldestKey)
            } else {
                break
            }
        }
    }

    /// The cached address and the upstream headers the resolver minted for it.
    static func take(_ key: String) -> (url: String, headers: [String: String])? {
        lock.lock()
        defer { lock.unlock() }
        guard let entry = entries[key], entry.expires > Date() else { return nil }
        return (entry.url, entry.headers)
    }
}

/// One slot a cover download's completion fills before the semaphore lets the
/// caller read it. A captured `var` would do the same job, but the completion
/// runs on a URLSession queue and the compiler is right to complain about it.
private final class CoverOutcome {
    let lock = NSLock()
    var written = false
    var timedOut = false
}

/// SEC-02: refuses a cover redirect that leaves https for a host the cleartext
/// rule does not trust. Android's `saveCover` follows redirects by hand and
/// re-checks every hop; URLSession follows on its own, so the check lives in
/// the delegate. A refused hop leaves the 3xx response as the final one, which
/// the caller's 2xx guard turns into "no artwork".
private final class CoverRedirectGuard: NSObject, URLSessionTaskDelegate {

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        guard let url = request.url, let scheme = url.scheme?.lowercased() else {
            completionHandler(nil)
            return
        }
        if scheme == "https" {
            completionHandler(request)
            return
        }
        if scheme == "http", let host = url.host,
           TurkifySupport.isTrustworthyCleartextHost(host) {
            completionHandler(request)
            return
        }
        completionHandler(nil)
    }
}
