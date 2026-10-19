import Foundation
import AVFoundation
import Capacitor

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
    ]

    private let workQueue = DispatchQueue(label: "turkify.plugin", qos: .userInitiated)
    private lazy var searchService = TurkifySearchService()
    private lazy var verifyService = TurkifyVerify()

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
                    "version": "0.1.0-ios",
                    "accessMode": "local",
                    "platform": "ios",
                ])
            case ("/api/search", "GET"):
                let result = searchService.search(url, headers)
                resolve(call, result.status, result.body, nil)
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
            case ("/api/format", "GET"):
                // The phone cannot probe a stream (no yt-dlp here). A fixed
                // "mp4a" answer labeled every row MP4A, Opus ones included;
                // no info leaves the codec badge off instead.
                resolveJson(call, 502, TurkifySupport.jsonError("Format bilgisi alınamadı."))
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
            case ("/api/media/save", "POST"):
                try mediaSave(call, requestUrl: url, data: bodyData)
            case ("/api/download", "GET"):
                // No downloader lives on iOS; progress always answers zero
                // so a stale poll cannot hang the page.
                resolveJson(call, 200, ["percent": 0, "phase": "downloading"])
            case ("/api/download", "POST"):
                resolveJson(call, 501, [
                    "code": "UNSUPPORTED_ON_IOS",
                    "error": "Telefonda indirme yok. Müziği bilgisayardan aktarın (Settings → Devices).",
                ])
            case ("/api/download/cancel", "POST"):
                resolveJson(call, 200, ["cancelled": true])
            case ("/api/devices", "GET"):
                devicesGet(call)
            case ("/api/devices", "PUT"):
                _ = try TurkifyDeviceStore.shared.write(body)
                devicesGet(call)
            case ("/api/transfer", "GET"):
                let job = TurkifyTransfer.current()
                resolveJson(call, 200, ["job": job?.toJson() ?? NSNull()])
            case ("/api/transfer", "POST"):
                transferPost(call, body)
            case ("/api/youtube/verify", "POST"):
                resolve(call, 200, verifyService.verifyYoutube(body),
                        ["Content-Type": "application/x-ndjson; charset=utf-8"])
            case ("/api/codec-migration", "GET"):
                // Never a migration job without a downloader.
                resolveJson(call, 200, ["job": NSNull()])
            case ("/api/codec-migration", "POST"):
                resolveJson(call, 501, [
                    "code": "UNSUPPORTED_ON_IOS",
                    "error": "Telefonda yeniden indirme yok. Biçimi bilgisayardan değiştirin.",
                ])
            case ("/api/device-keys", "GET"):
                // The bundle a transfer pulled from the main device. Served to
                // this phone's own web UI only (the bridge is WebView-bound).
                let bundle = TurkifyStorage.shared.readSharedSettings()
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
            case .headphones, .headset:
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

    /// Writes a track picked on the phone into the `Musics` folder - the
    /// Swift twin of the desktop's /api/media/save. Same size cap, same
    /// same-name-same-size skip, same unique-name fallback.
    private func mediaSave(_ call: CAPPluginCall, requestUrl: String, data: Data?) throws {
        let allowedExtensions: Set<String> = [
            ".mp3", ".m4a", ".opus", ".ogg", ".oga", ".webm", ".wav", ".flac", ".aac",
        ]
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
        guard allowedExtensions.contains(ext) else {
            resolveJson(call, 400, TurkifySupport.jsonError("Desteklenmeyen dosya türü."))
            return
        }
        guard let data = data, data.count >= 1024 else {
            resolveJson(call, 400, TurkifySupport.jsonError("Dosya çok küçük."))
            return
        }
        guard data.count <= 100 * 1024 * 1024 else {
            resolveJson(call, 413, TurkifySupport.jsonError("Dosya çok büyük."))
            return
        }

        let stem = sanitizeMusicFileName(String(rawName[..<dot]))
        let desired = "\(stem)\(ext)"

        // The bytes land in a private staging file first, then moveItem claims
        // the name: it fails when the destination exists, so two concurrent
        // saves of the same name never overwrite each other - the loser tries
        // the next suffix instead of silently dropping the first file.
        let staging = TurkifyStorage.shared.musicDirectory
            .appendingPathComponent(".\(desired).save-\(UUID().uuidString)")
        try data.write(to: staging, options: .atomic)
        defer { try? FileManager.default.removeItem(at: staging) }
        var name = desired
        var index = 2
        for _ in 0..<502 {
            guard let candidate = TurkifyStorage.shared.safeChild(name) else { break }
            if FileManager.default.fileExists(atPath: candidate.path) {
                // Same name and same size: the track is already here.
                if name == desired,
                   let size = try? FileManager.default.attributesOfItem(atPath: candidate.path)[.size] as? Int,
                   size == data.count {
                    resolveJson(call, 200, ["saved": false, "skipped": true, "name": desired])
                    return
                }
            } else {
                do {
                    try FileManager.default.moveItem(at: staging, to: candidate)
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
