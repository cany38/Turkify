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
    private var observersConfigured = false
    private var observerTokens: [NSObjectProtocol] = []
    private var sessionActive = false
    /// Last reported playback rate, so the lock screen's play/pause button
    /// can resolve a toggle into the action the web player understands.
    private var lastRate: Double = 0.0
    private var wasInterruptedWhilePlaying = false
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
        configureObservers()
        // The audio session is activated by `apply` once playback really
        // starts; doing it here would interrupt music in another app as soon
        // as Turkify opens.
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
        MPRemoteCommandCenter.shared().likeCommand.isActive = liked

        if let coverURL = TurkifyRuntime.coverURL(for: cover) {
            if let image = UIImage(contentsOfFile: coverURL.path) {
                info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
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
        // BUG #148: Enable seek (changePlaybackPosition)
        center.changePlaybackPositionCommand.isEnabled = true
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            self?.dispatchSeek(event.positionTime)
            return .success
        }
        // BUG #148: Configure skip forward (15s) and skip backward (15s) intervals
        center.skipForwardCommand.preferredIntervals = [15]
        center.skipForwardCommand.isEnabled = true
        center.skipForwardCommand.addTarget { [weak self] event in
            guard let self = self, let skipEvent = event as? MPSkipIntervalCommandEvent else {
                return .commandFailed
            }
            let interval = skipEvent.interval > 0 ? skipEvent.interval : 15.0
            self.lock.lock()
            let currentPos = (MPNowPlayingInfoCenter.default().nowPlayingInfo?[MPNowPlayingInfoPropertyElapsedPlaybackTime] as? Double) ?? 0.0
            let duration = (MPNowPlayingInfoCenter.default().nowPlayingInfo?[MPMediaItemPropertyPlaybackDuration] as? Double) ?? 0.0
            self.lock.unlock()
            let target = duration > 0 ? min(duration, currentPos + interval) : currentPos + interval
            self.dispatchSeek(target)
            return .success
        }
        center.skipBackwardCommand.preferredIntervals = [15]
        center.skipBackwardCommand.isEnabled = true
        center.skipBackwardCommand.addTarget { [weak self] event in
            guard let self = self, let skipEvent = event as? MPSkipIntervalCommandEvent else {
                return .commandFailed
            }
            let interval = skipEvent.interval > 0 ? skipEvent.interval : 15.0
            self.lock.lock()
            let currentPos = (MPNowPlayingInfoCenter.default().nowPlayingInfo?[MPNowPlayingInfoPropertyElapsedPlaybackTime] as? Double) ?? 0.0
            self.lock.unlock()
            let target = max(0.0, currentPos - interval)
            self.dispatchSeek(target)
            return .success
        }
    }

    // MARK: - Audio Session Notifications

    private func configureObservers() {
        guard !observersConfigured else { return }
        observersConfigured = true

        let notificationCenter = NotificationCenter.default

        // BUG #017 & BUG #147: Listen for audio session interruptions (phone calls, Siri, alarms)
        let token1 = notificationCenter.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil, queue: nil
        ) { [weak self] note in
            self?.handleInterruption(note)
        }
        observerTokens.append(token1)

        // BUG #149: Listen for route changes (AirPods/Bluetooth disconnect)
        let token2 = notificationCenter.addObserver(
            forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil
        ) { [weak self] note in
            self?.handleRouteChange(note)
        }
        observerTokens.append(token2)

        // BUG #149: Listen for media services reset
        let token3 = notificationCenter.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil
        ) { [weak self] note in
            self?.handleMediaServicesWereReset(note)
        }
        observerTokens.append(token3)
    }

    deinit {
        for token in observerTokens {
            NotificationCenter.default.removeObserver(token)
        }
        observerTokens.removeAll()
    }

    /// BUG #017 & BUG #147: Interruption began (phone call, alarm) -> pause playback.
    /// Interruption ended -> if options contain shouldResume and playback was active before, resume.
    private func handleInterruption(_ note: Notification) {
        guard let info = note.userInfo,
              let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: rawType) else { return }

        switch type {
        case .began:
            lock.lock()
            wasInterruptedWhilePlaying = sessionActive && (lastRate > 0.0)
            lastRate = 0.0
            lock.unlock()
            dispatch("pause")

        case .ended:
            guard let rawOptions = info[AVAudioSessionInterruptionOptionKey] as? UInt else { return }
            let options = AVAudioSession.InterruptionOptions(rawValue: rawOptions)

            lock.lock()
            let shouldResume = wasInterruptedWhilePlaying && options.contains(.shouldResume)
            wasInterruptedWhilePlaying = false
            lock.unlock()

            if shouldResume {
                lock.lock()
                activateSessionLocked()
                lock.unlock()
                dispatch("play")
            }

        @unknown default:
            break
        }
    }

    /// BUG #149: Headphones unplugged or Bluetooth/AirPods disconnected:
    /// Pauses immediately to prevent sound blasting through the speaker.
    private func handleRouteChange(_ note: Notification) {
        guard let info = note.userInfo,
              let raw = info[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return }

        var shouldPause = false
        if reason == .oldDeviceUnavailable {
            shouldPause = true
        } else if reason == .categoryChange || reason == .routeConfigurationChange {
            if let previousRoute = info[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription {
                let hadHeadphones = previousRoute.outputs.contains { desc in
                    desc.portType == .headphones || desc.portType == .bluetoothA2DP ||
                    desc.portType == .bluetoothHFP || desc.portType == .bluetoothLE
                }
                let currentOutputs = AVAudioSession.sharedInstance().currentRoute.outputs
                let currentlyHasHeadphones = currentOutputs.contains { desc in
                    desc.portType == .headphones || desc.portType == .bluetoothA2DP ||
                    desc.portType == .bluetoothHFP || desc.portType == .bluetoothLE
                }
                if hadHeadphones && !currentlyHasHeadphones {
                    shouldPause = true
                }
            }
        }

        if shouldPause {
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                self.lock.lock()
                // BUG #149: Check both sessionActive and lastRate. If session is active
                // (e.g. buffering or transitioning tracks), pausing is mandatory.
                let active = self.sessionActive || self.lastRate > 0.0
                self.lastRate = 0.0
                self.lock.unlock()
                if active {
                    self.dispatch("pause")
                }
            }
        }
    }

    /// BUG #149: iOS mediaserverd crashed or was restarted: re-synchronize state.
    private func handleMediaServicesWereReset(_ note: Notification) {
        lock.lock()
        sessionActive = false
        commandsConfigured = false
        let wasPlaying = lastRate > 0.5
        lock.unlock()

        configureCommands()

        if wasPlaying {
            lock.lock()
            activateSessionLocked()
            lock.unlock()
            dispatch("play")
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
