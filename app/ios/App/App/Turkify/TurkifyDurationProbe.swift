import AVFoundation
import Foundation

/// Reads a playable duration for files whose metadata record has none.
///
/// The first pass is a small EBML/WebM header parser. It only touches the
/// first 64 KB, which keeps a large Opus library responsive. AVFoundation is
/// the fallback for everything else.
enum TurkifyDurationProbe {
    private static let headerBytes = 64 * 1024
    private static let segmentId: UInt64 = 0x18538067
    private static let infoId: UInt64 = 0x1549A966
    private static let timestampScaleId: UInt64 = 0x2AD7B1
    private static let durationId: UInt64 = 0x4489

    static func seconds(for url: URL) -> Double {
        if let parsed = webmSeconds(for: url), parsed > 0 {
            return parsed
        }
        return assetSeconds(for: url)
    }

    private static func webmSeconds(for url: URL) -> Double? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        guard let data = try? handle.read(upToCount: headerBytes), !data.isEmpty else { return nil }
        return parseWebmDurationSeconds([UInt8](data))
    }

    /// Visible to the unit tests: a real EBML header byte array in, seconds out.
    static func parseWebmDurationSeconds(_ bytes: [UInt8]) -> Double? {
        guard bytes.count >= 2 else { return nil }
        var info = Info()
        scan(bytes, 0, bytes.count, &info)
        guard info.duration > 0 else { return nil }
        let seconds = info.duration * (Double(info.timestampScale) / 1_000_000_000.0)
        return seconds.isFinite && seconds > 0 ? seconds : nil
    }

    private static func scan(_ bytes: [UInt8], _ start: Int, _ end: Int, _ info: inout Info) -> Bool {
        var offset = start
        while offset < end {
            guard let id = readElement(bytes, offset, end, isId: true) else { return false }
            offset += id.length
            guard let size = readElement(bytes, offset, end, isId: false) else { return false }
            offset += size.length
            let payloadStart = offset

            if id.value == segmentId {
                let segmentEnd: Int
                if size.unknown {
                    segmentEnd = end
                } else {
                    let declared = UInt64(payloadStart) + size.value
                    segmentEnd = Int(min(UInt64(end), declared))
                }
                if scan(bytes, payloadStart, segmentEnd, &info) { return true }
                if size.unknown || UInt64(payloadStart) + size.value >= UInt64(end) { return false }
                offset = payloadStart + Int(size.value)
                continue
            }

            if size.unknown { return false }
            guard size.value <= UInt64(end - payloadStart) else { return false }
            let payloadEnd = payloadStart + Int(size.value)
            if id.value == infoId, scanInfo(bytes, payloadStart, payloadEnd, &info) {
                return true
            }
            offset = payloadEnd
        }
        return info.duration > 0
    }

    private static func scanInfo(_ bytes: [UInt8], _ start: Int, _ end: Int, _ info: inout Info) -> Bool {
        var offset = start
        while offset < end {
            guard let id = readElement(bytes, offset, end, isId: true) else { break }
            offset += id.length
            guard let size = readElement(bytes, offset, end, isId: false) else { break }
            offset += size.length
            guard size.value <= UInt64(end - offset) else { break }
            let payloadEnd = offset + Int(size.value)
            if id.value == timestampScaleId {
                info.timestampScale = readUnsigned(bytes, offset, payloadEnd)
            } else if id.value == durationId {
                info.duration = readFloat(bytes, offset, payloadEnd)
            }
            offset = payloadEnd
        }
        return info.duration > 0
    }

    private static func readUnsigned(_ bytes: [UInt8], _ start: Int, _ end: Int) -> UInt64 {
        var value: UInt64 = 0
        for index in start..<min(end, start + 8) {
            value = (value << 8) | UInt64(bytes[index])
        }
        return value
    }

    private static func readFloat(_ bytes: [UInt8], _ start: Int, _ end: Int) -> Double {
        let size = end - start
        if size == 4 {
            var bits: UInt32 = 0
            for index in start..<end {
                bits = (bits << 8) | UInt32(bytes[index])
            }
            return Double(Float(bitPattern: bits))
        }
        if size == 8 {
            var bits: UInt64 = 0
            for index in start..<end {
                bits = (bits << 8) | UInt64(bytes[index])
            }
            return Double(bitPattern: bits)
        }
        return 0
    }

    private static func readElement(_ bytes: [UInt8], _ offset: Int, _ end: Int, isId: Bool) -> Element? {
        guard offset >= 0, offset < end else { return nil }
        let length = vintLength(bytes[offset])
        guard length > 0, offset + length <= end else { return nil }
        var value: UInt64 = 0
        for index in 0..<length {
            value = (value << 8) | UInt64(bytes[offset + index])
        }
        if isId { return Element(value: value, length: length, unknown: false) }
        let unknownMask = (UInt64(1) << UInt64(7 * length)) - 1
        let payload = value & unknownMask
        return Element(value: payload, length: length, unknown: payload == unknownMask)
    }

    private static func vintLength(_ first: UInt8) -> Int {
        for length in 1...8 {
            if (first & (0x80 >> UInt8(length - 1))) != 0 { return length }
        }
        return 0
    }

    private static func assetSeconds(for url: URL) -> Double {
        let asset = AVURLAsset(url: url)
        let semaphore = DispatchSemaphore(value: 0)
        asset.loadValuesAsynchronously(forKeys: ["duration"]) {
            semaphore.signal()
        }
        semaphore.wait()
        var error: NSError?
        guard asset.statusOfValue(forKey: "duration", error: &error) == .loaded else { return 0 }
        let seconds = asset.duration.seconds
        return seconds.isFinite && seconds > 0 ? seconds : 0
    }

    private struct Element {
        let value: UInt64
        let length: Int
        let unknown: Bool
    }

    private struct Info {
        var timestampScale: UInt64 = 1_000_000
        var duration: Double = 0
    }
}
