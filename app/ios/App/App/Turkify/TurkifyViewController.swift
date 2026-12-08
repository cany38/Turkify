import UIKit
import WebKit
import Capacitor

/// Registers the Turkify plugin and the turkifystream:// scheme handler with
/// Capacitor's bridge. The scheme handler must be attached before the web
/// view exists, which is why this subclass overrides the configuration hook
/// instead of configuring anything after load.
class TurkifyViewController: CAPBridgeViewController {

    private let streamHandler = TurkifyStreamHandler()
    private lazy var uiHandler = TurkifyUiMessageHandler(viewController: self)

    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = super.instanceDescriptor()
        if let unlocked = TurkifyUiVault.unlockedPath() {
            descriptor.appLocation = URL(fileURLWithPath: unlocked, isDirectory: true)
        }
        return descriptor
    }

    override func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let configuration = super.webViewConfiguration(for: instanceConfiguration)
        configuration.setURLSchemeHandler(streamHandler, forURLScheme: "turkifystream")
        configuration.userContentController.addScriptMessageHandler(uiHandler, contentWorld: .page, name: "turkifyUi")
        configuration.userContentController.addUserScript(TurkifyUiMessageHandler.bridgeUserScript)
        // A video podcast may pop out into the system's floating window.
        configuration.allowsPictureInPictureMediaPlayback = true
        // BUG #029: Enable inline audio/video playback and permit programmatic media playback without direct touch gestures
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        return configuration
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        configureWebView()
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        configureWebView()
        bridge?.registerPluginInstance(TurkifyPlugin())
        TurkifyNowPlaying.shared.attach(bridge: bridge)
    }

    /// BUG #029: Disable WebView rubber-band bouncing and optimize safe area inset handling
    private func configureWebView() {
        guard let webView = self.webView else { return }
        webView.scrollView.bounces = false
        webView.scrollView.alwaysBounceVertical = false
        webView.scrollView.alwaysBounceHorizontal = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.isOpaque = false
        webView.backgroundColor = .black
        webView.scrollView.backgroundColor = .black
    }
}
