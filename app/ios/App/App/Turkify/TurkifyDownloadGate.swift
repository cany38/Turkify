import Foundation

/// One provider download at a time on iOS, with the desktop/Android spacing:
/// fresh extractions wait five seconds after the previous download, cached
/// extractions do not, and a 429/bot signal pauses new downloads for a minute.
final class TurkifyDownloadGate {
    static let shared = TurkifyDownloadGate()

    private let condition = NSCondition()
    private var active = false
    private var lastFinishedAt: Date?
    private var pausedUntil: Date?

    private init() {}

    func acquire(codec: Bool, fromCache: Bool) {
        condition.lock()
        defer { condition.unlock() }
        while true {
            let now = Date()
            let gapReady = fromCache ? now : (lastFinishedAt?.addingTimeInterval(5) ?? now)
            let paused = pausedUntil ?? now
            let readyAt = max(gapReady, paused)
            if !active && now >= readyAt {
                active = true
                return
            }
            let wait = active ? 1.0 : max(0.05, min(1.0, readyAt.timeIntervalSince(now)))
            condition.wait(until: Date().addingTimeInterval(wait))
        }
    }

    func release() {
        condition.lock()
        active = false
        lastFinishedAt = Date()
        condition.broadcast()
        condition.unlock()
    }

    func pauseForEnforcement() {
        condition.lock()
        let until = Date().addingTimeInterval(60)
        if until > (pausedUntil ?? .distantPast) { pausedUntil = until }
        condition.broadcast()
        condition.unlock()
    }
}
