import Foundation
import CryptoKit
import CommonCrypto
import Security
import WebKit

/// AES-256-GCM decryption and archive parsing matching `r10-encrypt-ui.mjs`.
enum TurkifyUiCrypto {
    static let checkAad = Data("turkify-ui-check-v1".utf8)
    static let archiveAad = Data("turkify-ui-archive-v1".utf8)
    static let checkPlain = Data("turkify-ui-check-v1".utf8)
    private static let magic = Data("TURKIFYUI1".utf8)

    struct Manifest: Decodable {
        let format: Int
        let version: String
        let saltEncBase64: String
        let iterations: Int
        let checkNonceBase64: String
        let checkCipherBase64: String
        let archiveSha256: String?
    }

    private struct ArchiveHeader: Decodable {
        struct Entry: Decodable {
            let path: String
            let size: Int
        }
        let files: [Entry]
    }

    enum CryptoError: LocalizedError {
        case invalidManifest
        case invalidKey
        case wrongPassword
        case corruptArchive(String)

        var errorDescription: String? {
            switch self {
            case .invalidManifest:
                return "Şifreli arayüz bildirisi geçersiz."
            case .invalidKey:
                return "Arayüz anahtarı geçersiz."
            case .wrongPassword:
                return "Şifre yanlış."
            case .corruptArchive(let detail):
                return detail
            }
        }
    }

    static func parseManifest(_ data: Data) throws -> Manifest {
        let manifest = try JSONDecoder().decode(Manifest.self, from: data)
        guard manifest.format == 1,
              !manifest.version.isEmpty,
              !manifest.saltEncBase64.isEmpty,
              manifest.iterations >= 100_000 else {
            throw CryptoError.invalidManifest
        }
        return manifest
    }

    static func decodeKey(_ text: String) throws -> Data {
        guard let key = Data(base64Encoded: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              key.count == 32 else {
            throw CryptoError.invalidKey
        }
        return key
    }

    static func deriveKey(password: String, saltBase64: String, iterations: Int) throws -> Data {
        let normalized = password.precomposedStringWithCanonicalMapping
        guard !normalized.isEmpty,
              let salt = Data(base64Encoded: saltBase64),
              salt.count >= 16,
              iterations >= 100_000 else {
            throw CryptoError.wrongPassword
        }
        let passwordData = Data(normalized.utf8)
        var derived = Data(count: 32)
        let status = derived.withUnsafeMutableBytes { derivedRaw -> CCCryptorStatus in
            guard let derivedBase = derivedRaw.bindMemory(to: UInt8.self).baseAddress else {
                return CCCryptorStatus(kCCMemoryFailure)
            }
            return salt.withUnsafeBytes { saltRaw in
                guard let saltBase = saltRaw.bindMemory(to: UInt8.self).baseAddress else {
                    return CCCryptorStatus(kCCParamError)
                }
                return passwordData.withUnsafeBytes { passRaw in
                    guard let passBase = passRaw.bindMemory(to: Int8.self).baseAddress else {
                        return CCCryptorStatus(kCCParamError)
                    }
                    return CCKeyDerivationPBKDF(
                        CCPBKDFAlgorithm(kCCPBKDF2),
                        passBase,
                        passwordData.count,
                        saltBase,
                        salt.count,
                        CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256),
                        UInt32(iterations),
                        derivedBase,
                        32
                    )
                }
            }
        }
        guard status == kCCSuccess else {
            throw CryptoError.invalidKey
        }
        return derived
    }

    static func verifyCheck(manifest: Manifest, keyData: Data) -> Bool {
        guard keyData.count == 32,
              let nonceData = Data(base64Encoded: manifest.checkNonceBase64),
              let cipherWithTag = Data(base64Encoded: manifest.checkCipherBase64),
              nonceData.count == 12,
              cipherWithTag.count >= 16 else {
            return false
        }
        do {
            let nonce = try AES.GCM.Nonce(data: nonceData)
            let ciphertext = cipherWithTag.dropLast(16)
            let tag = cipherWithTag.suffix(16)
            let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
            let plain = try AES.GCM.open(box, using: SymmetricKey(data: keyData), authenticating: checkAad)
            return plain == checkPlain
        } catch {
            return false
        }
    }

    static func decryptArchive(encrypted: Data, keyData: Data) throws -> [(path: String, data: Data)] {
        guard encrypted.count >= 28 else {
            throw CryptoError.corruptArchive("Şifreli arayüz paketi bozuk.")
        }
        let plain: Data
        do {
            let nonce = try AES.GCM.Nonce(data: encrypted.prefix(12))
            let ciphertext = encrypted.dropFirst(12).dropLast(16)
            let tag = encrypted.suffix(16)
            let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
            plain = try AES.GCM.open(box, using: SymmetricKey(data: keyData), authenticating: archiveAad)
        } catch {
            throw CryptoError.corruptArchive("Şifreli arayüz paketi açılamadı; anahtar uymuyor.")
        }
        return try parseArchive(plain)
    }

    private static func parseArchive(_ plain: Data) throws -> [(path: String, data: Data)] {
        let bytes = Data(plain)
        guard bytes.count >= 14, bytes.prefix(10) == magic else {
            throw CryptoError.corruptArchive("Arayüz paketi biçimi geçersiz.")
        }
        let headerLength = Int(
            (UInt32(bytes[10]) << 24) |
            (UInt32(bytes[11]) << 16) |
            (UInt32(bytes[12]) << 8) |
            UInt32(bytes[13])
        )
        let headerEnd = 14 + headerLength
        guard headerLength >= 2, headerEnd <= bytes.count else {
            throw CryptoError.corruptArchive("Arayüz paketi başlığı kesik.")
        }
        let header = try JSONDecoder().decode(ArchiveHeader.self, from: bytes.subdata(in: 14..<headerEnd))
        var files: [(path: String, data: Data)] = []
        files.reserveCapacity(header.files.count)
        var offset = headerEnd
        for entry in header.files {
            guard isSafeRelativePath(entry.path),
                  entry.size >= 0,
                  offset + entry.size <= bytes.count else {
                throw CryptoError.corruptArchive("Arayüz paketinde güvensiz dosya var.")
            }
            files.append((entry.path, bytes.subdata(in: offset..<(offset + entry.size))))
            offset += entry.size
        }
        guard offset == bytes.count else {
            throw CryptoError.corruptArchive("Arayüz paketinde artık veri var.")
        }
        return files
    }

    private static func isSafeRelativePath(_ path: String) -> Bool {
        if path.isEmpty || path.hasPrefix("/") || path.contains("\\") { return false }
        for part in path.split(separator: "/", omittingEmptySubsequences: false) {
            if part.isEmpty || part == ".." { return false }
        }
        return true
    }
}

/// Decrypts the bundled UI archive into private Application Support storage and
/// persists the derived 32-byte key in the iOS Keychain (this-device-only).
enum TurkifyUiVault {
    private static let keychainService = "com.cany38.turkify.ui"
    private static let keychainAccount = "turkify-ui-key-v1"
    private static let markerName = ".ok"
    private static let lock = NSLock()

    static func statusJson() -> String {
        lock.lock()
        defer { lock.unlock() }
        do {
            let manifest = try loadManifestLocked()
            let unlocked = unlockedPathLocked(manifest: manifest) != nil
            return TurkifySupport.jsonString([
                "locked": !unlocked,
                "version": manifest.version,
                "saltEncBase64": manifest.saltEncBase64,
                "iterations": manifest.iterations,
                "checkNonceBase64": manifest.checkNonceBase64,
                "checkCipherBase64": manifest.checkCipherBase64,
            ])
        } catch {
            return TurkifySupport.jsonString([
                "locked": true,
                "error": error.localizedDescription,
            ])
        }
    }

    /// Called before the first page load; returns the decrypted web root or nil for the loader.
    static func unlockedPath() -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard let manifest = try? loadManifestLocked() else { return nil }
        return unlockedPathLocked(manifest: manifest)
    }

    static func unlock(keyBase64: String) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        let manifest = try loadManifestLocked()
        let key = try TurkifyUiCrypto.decodeKey(keyBase64)
        guard TurkifyUiCrypto.verifyCheck(manifest: manifest, keyData: key) else {
            throw TurkifyUiCrypto.CryptoError.wrongPassword
        }
        try storeKey(key)
        return try decryptIntoLocked(manifest: manifest, keyData: key).path
    }

    static func unlock(password: String) throws -> String {
        lock.lock()
        defer { lock.unlock() }
        let manifest = try loadManifestLocked()
        let key = try TurkifyUiCrypto.deriveKey(
            password: password,
            saltBase64: manifest.saltEncBase64,
            iterations: manifest.iterations
        )
        guard TurkifyUiCrypto.verifyCheck(manifest: manifest, keyData: key) else {
            throw TurkifyUiCrypto.CryptoError.wrongPassword
        }
        try storeKey(key)
        return try decryptIntoLocked(manifest: manifest, keyData: key).path
    }

    static func clear() {
        lock.lock()
        defer { lock.unlock() }
        deleteKey()
        if let root = try? vaultRootDirectory() {
            try? FileManager.default.removeItem(at: root)
        }
    }

    // MARK: - Internals

    private static func unlockedPathLocked(manifest: TurkifyUiCrypto.Manifest) -> String? {
        guard let key = loadKey(),
              TurkifyUiCrypto.verifyCheck(manifest: manifest, keyData: key) else {
            if let root = try? vaultRootDirectory(),
               let target = try? targetDirectory(root: root, manifest: manifest),
               FileManager.default.fileExists(atPath: target.path) {
                try? FileManager.default.removeItem(at: target)
            }
            return nil
        }
        if let root = try? vaultRootDirectory(),
           let target = try? targetDirectory(root: root, manifest: manifest),
           FileManager.default.fileExists(atPath: target.appendingPathComponent(markerName).path) {
            return target.path
        }
        return try? decryptIntoLocked(manifest: manifest, keyData: key).path
    }

    private static func decryptIntoLocked(manifest: TurkifyUiCrypto.Manifest, keyData: Data) throws -> URL {
        guard let archiveUrl = bundledPublicURL()?.appendingPathComponent("ui.enc"),
              let encrypted = try? Data(contentsOf: archiveUrl) else {
            throw TurkifyUiCrypto.CryptoError.corruptArchive("Şifreli arayüz paketi bulunamadı.")
        }
        let files = try TurkifyUiCrypto.decryptArchive(encrypted: encrypted, keyData: keyData)
        let root = try vaultRootDirectory()
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        TurkifyStorage.excludeFromBackup(root)

        let target = try targetDirectory(root: root, manifest: manifest)
        let temp = root.appendingPathComponent("\(target.lastPathComponent).tmp-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)

        do {
            for item in files {
                let fileUrl = temp.appendingPathComponent(item.path)
                let parent = fileUrl.deletingLastPathComponent()
                try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
                try item.data.write(to: fileUrl, options: .atomic)
            }
            try Data("ok".utf8).write(to: temp.appendingPathComponent(markerName), options: .atomic)
            if FileManager.default.fileExists(atPath: target.path) {
                try FileManager.default.removeItem(at: target)
            }
            try FileManager.default.moveItem(at: temp, to: target)
            TurkifyStorage.excludeFromBackup(target)
            pruneStaleVersions(in: root, keeping: target.lastPathComponent)
            return target
        } catch {
            try? FileManager.default.removeItem(at: temp)
            throw error
        }
    }

    private static func pruneStaleVersions(in root: URL, keeping currentName: String) {
        guard let entries = try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) else {
            return
        }
        for entry in entries where entry.lastPathComponent != currentName {
            try? FileManager.default.removeItem(at: entry)
        }
    }

    private static func bundledPublicURL() -> URL? {
        if let dir = Bundle.main.url(forResource: "public", withExtension: nil) {
            return dir
        }
        return Bundle.main.resourceURL?.appendingPathComponent("public", isDirectory: true)
    }

    private static func loadManifestLocked() throws -> TurkifyUiCrypto.Manifest {
        guard let url = bundledPublicURL()?.appendingPathComponent("ui.manifest.json"),
              let data = try? Data(contentsOf: url) else {
            throw TurkifyUiCrypto.CryptoError.invalidManifest
        }
        return try TurkifyUiCrypto.parseManifest(data)
    }

    private static func vaultRootDirectory() throws -> URL {
        let base = try FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        return base.appendingPathComponent("turkify-ui", isDirectory: true)
    }

    private static func targetDirectory(root: URL, manifest: TurkifyUiCrypto.Manifest) throws -> URL {
        let hash = manifest.archiveSha256 ?? ""
        let prefix = hash.count >= 12 ? String(hash.prefix(12)) : "archive"
        return root.appendingPathComponent("\(manifest.version)-\(prefix)", isDirectory: true)
    }

    // MARK: - Keychain (device-local, excluded from iCloud backup)

    private static func storeKey(_ key: Data) throws {
        deleteKey()
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: key,
        ]
        let status = SecItemAdd(query as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw TurkifyUiCrypto.CryptoError.corruptArchive("Anahtar güvenli depoya yazılamadı.")
        }
    }

    private static func loadKey() -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data, data.count == 32 else {
            return nil
        }
        return data
    }

    private static func deleteKey() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
        ]
        SecItemDelete(query as CFDictionary)
    }
}

/// Async WKWebView bridge (`window.__turkifyUiNative`) used by the plain R10 loader
/// before the encrypted UI is extracted and switched in via `setServerBasePath`.
final class TurkifyUiMessageHandler: NSObject, WKScriptMessageHandlerWithReply {
    private weak var viewController: TurkifyViewController?
    private let queue = DispatchQueue(label: "turkify.ui.vault", qos: .userInitiated)

    static let bridgeUserScript: WKUserScript = {
        let source = """
        window.__turkifyUiNative = {
          status: function() {
            return window.webkit.messageHandlers.turkifyUi.postMessage({ action: "status" });
          },
          unlock: function(keyBase64) {
            return window.webkit.messageHandlers.turkifyUi.postMessage({ action: "unlock", keyBase64: keyBase64 });
          },
          unlockPassword: function(password) {
            return window.webkit.messageHandlers.turkifyUi.postMessage({ action: "unlockPassword", password: password });
          }
        };
        """
        return WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }()

    init(viewController: TurkifyViewController) {
        self.viewController = viewController
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        let body = message.body as? [String: Any] ?? [:]
        let action = body["action"] as? String ?? ""
        queue.async { [weak self] in
            switch action {
            case "status":
                let json = TurkifyUiVault.statusJson()
                DispatchQueue.main.async { replyHandler(json, nil) }
            case "unlock":
                let key = body["keyBase64"] as? String ?? ""
                do {
                    let path = try TurkifyUiVault.unlock(keyBase64: key)
                    DispatchQueue.main.async {
                        self?.viewController?.setServerBasePath(path: path)
                        replyHandler("{\"ok\":true}", nil)
                    }
                } catch {
                    let json = TurkifySupport.jsonString(["error": error.localizedDescription])
                    DispatchQueue.main.async { replyHandler(json, nil) }
                }
            case "unlockPassword":
                let password = body["password"] as? String ?? ""
                do {
                    let path = try TurkifyUiVault.unlock(password: password)
                    DispatchQueue.main.async {
                        self?.viewController?.setServerBasePath(path: path)
                        replyHandler("{\"ok\":true}", nil)
                    }
                } catch {
                    let json = TurkifySupport.jsonString(["error": error.localizedDescription])
                    DispatchQueue.main.async { replyHandler(json, nil) }
                }
            default:
                let json = TurkifySupport.jsonString(["error": "Geçersiz arayüz isteği."])
                DispatchQueue.main.async { replyHandler(json, nil) }
            }
        }
    }
}
