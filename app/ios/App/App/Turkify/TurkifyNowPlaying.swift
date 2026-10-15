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
    /// Cover of a song that is not downloaded: only an https address exists,
    /// so it is fetched once and kept while that song is the one playing.
    private var currentRemoteCover: String?
    private var remoteArtUrl: String?
    private var remoteArt: UIImage?
    private var remoteArtLoading: String?
    private var remoteArtFailed: String?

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
        let remoteCover = (state["coverUrl"] as? String).flatMap {
            $0.hasPrefix("https://") && $0.count <= 2048 ? $0 : nil
        }
        let position = max(0, (state["position"] as? NSNumber)?.doubleValue ?? 0)
        let duration = max(0, (state["duration"] as? NSNumber)?.doubleValue ?? 0)
        let rate = max(0.01, (state["playbackRate"] as? NSNumber)?.doubleValue ?? 1)
        let liked = state["liked"] as? Bool ?? false

        lock.lock()
        defer { lock.unlock() }

        if playing {
            activateSessionLocked()
            updateNowPlayingLocked(
                title: title, artist: artist, cover: cover, remoteCover: remoteCover,
                position: position, duration: duration, rate: rate, liked: liked)
        } else if title != nil {
            updateNowPlayingLocked(
                title: title, artist: artist, cover: cover, remoteCover: remoteCover,
                position: position, duration: duration, rate: 0.0, liked: liked)
        } else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            deactivateSessionLocked()
        }
    }

    // MARK: - Audio session

    private func activateSessionLocked() {
        if sessionActive { return }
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

    private func updateNowPlayingLocked(title: String?, artist: String?, cover: String?, remoteCover: String?,
                                        position: Double, duration: Double, rate: Double,
                                        liked: Bool) {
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
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = duration > 0
            ? min(position, duration)
            : position
        if duration > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        } else {
            info.removeValue(forKey: MPMediaItemPropertyPlaybackDuration)
        }
        info[MPNowPlayingInfoPropertyPlaybackRate] = rate
        info[MPNowPlayingInfoPropertyIsLiked] = liked

        if let coverURL = TurkifyRuntime.coverURL(for: cover) {
            if let image = UIImage(contentsOfFile: coverURL.path),
               let artwork = MPMediaItemArtwork(boundsSize: image.size, requestHandler: { _ in image }) {
                info[MPMediaItemPropertyArtwork] = artwork
            }
            currentRemoteCover = nil
        } else if let remoteCover = remoteCover {
            currentRemoteCover = remoteCover
            if remoteCover == remoteArtUrl, let image = remoteArt {
                info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
            } else {
                // The previous song's cover must not stay up while this one loads.
                info.removeValue(forKey: MPMediaItemPropertyArtwork)
                loadRemoteArtLocked(remoteCover)
            }
        } else {
            currentRemoteCover = nil
            info.removeValue(forKey: MPMediaItemPropertyArtwork)
        }

        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    /// Fetches a stream's cover once. When it lands and the song is still the
    /// one playing, it goes straight onto the lock screen; a paused song sends
    /// no further state reports to carry it there.
    private func loadRemoteArtLocked(_ url: String) {
        guard remoteArtLoading != url, remoteArtFailed != url, let target = URL(string: url) else { return }
        // ATS is open app-wide, so the cleartext rule from the stream and
        // transfer paths has to be applied here too.
        if target.scheme == "http" && !TurkifySupport.isTrustworthyCleartextHost(target.host) {
            remoteArtFailed = url
            return
        }
        remoteArtLoading = url
        var request = URLRequest(url: target)
        request.timeoutInterval = 10
        URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
            guard let self = self else { return }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let image = (200..<300).contains(status) && (data?.count ?? 0) <= 5 * 1024 * 1024
                ? data.flatMap { UIImage(data: $0) }
                : nil
            self.lock.lock()
            defer { self.lock.unlock() }
            if self.remoteArtLoading == url { self.remoteArtLoading = nil }
            guard let image = image else {
                self.remoteArtFailed = url
                return
            }
            self.remoteArtUrl = url
            self.remoteArt = image
            guard self.currentRemoteCover == url,
                  var info = MPNowPlayingInfoCenter.default().nowPlayingInfo else { return }
            info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
            MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        }.resume()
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
        center.likeCommand.isEnabled = true
        center.likeCommand.addTarget { [weak self] _ in
            self?.dispatch("like")
            return .success
        }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            self?.dispatchSeek(event.positionTime)
            return .success
        }

        NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil
        ) { [weak self] note in
            self?.handleRouteChange(note)
        }
    }

    /// Headphones unplugged or a Bluetooth device dropped: the web player
    /// would carry on through the speaker or whatever output is left, so it
    /// is paused. A newly connected output changes nothing.
    private func handleRouteChange(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable else { return }
        // The poster may be inside apply() holding the lock; never wait on it here.
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            let wasPlaying = self.lastRate > 0.5
            self.lock.unlock()
            if wasPlaying { self.dispatch("pause") }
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

    private func dispatchSeek(_ seconds: Double) {
        guard seconds.isFinite, seconds >= 0 else { return }
        let script = "window.dispatchEvent(new CustomEvent('turkify-native-media-action',"
            + "{detail:{action:'seek',seconds:\(seconds)}}));"
        DispatchQueue.main.async { [weak self] in
            self?.bridge?.webView?.evaluateJavaScript(script, completionHandler: nil)
        }
    }
}
