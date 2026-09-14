import Foundation
import AVFoundation
import MediaPlayer
import UIKit
import Capacitor

/// Owns the native side of playback: the audio session that lets sound
/// continue with the screen off, the now-playing info on the lock screen,
/// and the remote commands (headset, lock screen, Control Center) that
/// travel back into the web player as custom events.
///
/// The web player still renders every sample - the equalizer, reverb and
/// remix graph live there. This class only tells iOS that playback is real,
/// which is what Android's foreground service does in its own way.
final class TurkifyNowPlaying {

    static let shared = TurkifyNowPlaying()

    private weak var bridge: CAPBridgeProtocol?
    private var commandsConfigured = false
    private var sessionActive = false
    /// Last reported playback rate, so the lock screen's play/pause button
    /// can resolve a toggle into the action the web player understands.
    private var lastRate: Double = 0.0
    private let lock = NSLock()

    private init() {}

    func attach(bridge: CAPBridgeProtocol?) {
        self.bridge = bridge
        configureCommands()
    }

    /// Applies POST /api/playback/state: playing keeps the session alive and
    /// paints the lock screen; a bare pause keeps the card; a stop clears it.
    func apply(_ state: [String: Any]) {
        let playing = state["playing"] as? Bool ?? false
        let title = state["title"] as? String
        let artist = state["artist"] as? String
        let cover = state["cover"] as? String

        lock.lock()
        defer { lock.unlock() }

        if playing {
            activateSessionLocked()
            updateNowPlayingLocked(title: title, artist: artist, cover: cover, rate: 1.0)
        } else if title != nil {
            updateNowPlayingLocked(title: title, artist: artist, cover: cover, rate: 0.0)
        } else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            deactivateSessionLocked()
        }
    }

    // MARK: - Audio session

    private func activateSessionLocked() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
            sessionActive = true
        } catch {
            // Without the session, background audio dies with the screen;
            // foreground playback is unaffected, so this must not throw.
        }
    }

    private func deactivateSessionLocked() {
        guard sessionActive else { return }
        sessionActive = false
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }

    // MARK: - Now playing info

    private func updateNowPlayingLocked(title: String?, artist: String?, cover: String?, rate: Double) {
        lastRate = rate
        var info: [String: Any] = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        if let title = title {
            info[MPMediaItemPropertyTitle] = title
        }
        if let artist = artist, !artist.isEmpty {
            info[MPMediaItemPropertyArtist] = artist
        } else {
            info.removeValue(forKey: MPMediaItemPropertyArtist)
        }
        info[MPNowPlayingInfoPropertyPlaybackRate] = rate

        if let coverURL = TurkifyRuntime.coverURL(for: cover) {
            if let image = UIImage(contentsOfFile: coverURL.path),
               let artwork = MPMediaItemArtwork(boundsSize: image.size, requestHandler: { _ in image }) {
                info[MPMediaItemPropertyArtwork] = artwork
            }
        } else {
            info.removeValue(forKey: MPMediaItemPropertyArtwork)
        }

        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    // MARK: - Remote commands

    private func configureCommands() {
        guard !commandsConfigured else { return }
        commandsConfigured = true

        let center = MPRemoteCommandCenter.shared()
        center.playCommand.addTarget { [weak self] _ in
            self?.dispatch("play")
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            self?.dispatch("pause")
            return .success
        }
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self = self else { return .commandFailed }
            // The web layer knows four actions; a toggle resolves into one.
            self.dispatch(self.lastRate > 0.5 ? "pause" : "play")
            return .success
        }
        center.nextTrackCommand.addTarget { [weak self] _ in
            self?.dispatch("next")
            return .success
        }
        center.previousTrackCommand.addTarget { [weak self] _ in
            self?.dispatch("previous")
            return .success
        }
    }

    /// Android's MainActivity does exactly this: the native side turns a
    /// media command into a DOM event the web player already listens for.
    private func dispatch(_ action: String) {
        let escaped = action.replacingOccurrences(of: "'", with: "")
        let script = "window.dispatchEvent(new CustomEvent('turkify-native-media-action',"
            + "{detail:{action:'\(escaped)'}}));"
        DispatchQueue.main.async { [weak self] in
            self?.bridge?.webView?.evaluateJavaScript(script, completionHandler: nil)
        }
    }
}
