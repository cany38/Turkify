import Foundation
import PythonKit

/// Runs the Android build's own downloader on iOS.
///
/// Android gets yt-dlp from Chaquopy, an embedded CPython. iOS has no such
/// package manager, so the same CPython is embedded by hand: Python.xcframework
/// from Python-Apple-support, with `yt-dlp` and the app's Python modules
/// shipped in the bundle. This class boots that interpreter once and calls
/// `turkify_ios_bridge`, the thin Python wrapper around the shared downloader.
///
/// The downloader itself is the exact file the Android build runs, so there is
/// no second extractor to keep in step with YouTube. Run
/// `ios/scripts/fetch_python.sh` once on the build Mac to stage the runtime.
final class TurkifyPython {

    static let shared = TurkifyPython()

    /// A call either produced JSON or said why it could not.
    enum Outcome {
        case ok(String)
        case failed(String)
    }

    private let lock = NSLock()
    private var state: State = .idle

    /// Where the app keeps music, so the Python side can find `cookies.txt`
    /// before any download has run. Set once from the plugin's `load()`.
    private static var musicDirectory = ""

    static func setMusicDirectory(_ directory: String) {
        musicDirectory = directory
    }

    private enum State { case idle, ready, unavailable }

    private init() {}

    /// Boots CPython. Safe from any queue; later calls are no-ops.
    @discardableResult
    func start() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        switch state {
        case .ready: return true
        case .unavailable: return false
        case .idle: break
        }

        guard let resources = Bundle.main.resourcePath else {
            state = .unavailable
            return false
        }
        let home = "\(resources)/python"
        let app = "\(resources)/app"
        let lib = "\(home)/lib/python3.13"
        let dynload = "\(lib)/lib-dynload"

        // Where the embedded CPython lives. The framework is linked too, so
        // `dlsym(RTLD_DEFAULT, "Py_Initialize")` usually finds it first; this
        // is the fallback for a build that only embedded it, and it is the
        // path PythonKit's own loader looks for.
        if let frameworks = Bundle.main.privateFrameworksPath {
            let candidate = "\(frameworks)/Python.framework/Python"
            if FileManager.default.fileExists(atPath: candidate) {
                setenv("PYTHON_LIBRARY", candidate, 1)
            }
        }

        // The interpreter reads these at Py_Initialize, which the first import
        // triggers - so they have to be set before that call, not after. The
        // three entries are the CPython iOS guide's: the standard library, its
        // binary extension modules, and the app's own Python (yt-dlp plus the
        // downloader shared with Android).
        setenv("PYTHONHOME", home, 1)
        setenv("PYTHONPATH", [app, lib, dynload].joined(separator: ":"), 1)
        setenv("PYTHONDONTWRITEBYTECODE", "1", 1)
        setenv("PYTHONUTF8", "1", 1)

        do {
            _ = try Python.attemptImport("turkify_ios_bridge")
            state = .ready
            return true
        } catch {
            state = .unavailable
            return false
        }
    }

    // MARK: - The bridge's entry points
    //
    // Every one returns JSON (or a failure message). They mirror
    // turkify_ios_bridge.py exactly.

    func downloadAudio(url: String, title: String, directory: String,
                       progressPath: String, format: String,
                       videoHeight: Int = 0) -> Outcome {
        downloadOutcome(call { bridge in
            bridge.download_audio(url, title, directory, progressPath, format, videoHeight)
        })
    }

    func downloadSearch(query: String, title: String, directory: String,
                        progressPath: String, format: String,
                        expectedDuration: Int, videoHeight: Int = 0) -> Outcome {
        downloadOutcome(call { bridge in
            bridge.download_search(query, title, directory, progressPath,
                                   format, expectedDuration, videoHeight)
        })
    }

    func searchYoutube(query: String, limit: Int) -> Outcome {
        call { bridge in bridge.search_youtube(query, limit) }
    }

    func probeFormat(source: String, value: String, format: String) -> Outcome {
        call { bridge in
            bridge.probe_format(source, value, format, Self.musicDirectory)
        }
    }

    func resolveStream(source: String, value: String, format: String,
                       expectedDuration: Int, videoHeight: Int = 0) -> Outcome {
        call { bridge in
            bridge.resolve_stream(source, value, format, expectedDuration, Self.musicDirectory, videoHeight)
        }
    }

    func spotifyPlaylist(url: String) -> Outcome {
        call { bridge in bridge.spotify_playlist(url) }
    }

    func youtubePlaylist(url: String, podcast: Bool) -> Outcome {
        call { bridge in bridge.youtube_playlist(url, podcast) }
    }

    func spotifySimilar(artist: String, title: String, limit: Int) -> Outcome {
        call { bridge in bridge.spotify_similar(artist, title, limit) }
    }

    // MARK: - Plumbing

    /// A download the bridge caught failing arrives as `{"error": ...}`.
    private func downloadOutcome(_ outcome: Outcome) -> Outcome {
        if case .ok(let json) = outcome,
           let message = TurkifySupport.parseObject(json)["error"] as? String {
            return .failed(message)
        }
        return outcome
    }

    private func call(_ body: (PythonObject) -> PythonObject) -> Outcome {
        guard start() else {
            return .failed("Python çalıştırıcısı bu pakette yok.")
        }
        do {
            let bridge = try Python.attemptImport("turkify_ios_bridge")
            let result = body(bridge)
            let text = result.description
            // A Python None comes back as the string "None".
            return text == "None" ? .failed("İndirici boş yanıt döndürdü.") : .ok(text)
        } catch {
            return .failed(Self.describe(error))
        }
    }

    /// The downloader's own wording, pulled out of the Python traceback.
    ///
    /// PythonKit hands back the whole `PythonError`, whose description ends
    /// with the exception line; the last non-empty line is the message the
    /// Android build shows too.
    private static func describe(_ error: Error) -> String {
        let text = String(describing: error)
        let lines = text
            .split(separator: "\n", omittingEmptySubsequences: true)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        let last = lines.last ?? "İndirme başarısız."
        return String(last.prefix(300))
    }
}
