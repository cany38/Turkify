import UIKit
import Capacitor

/// Registers the Turkify plugin and the turkifystream:// scheme handler with
/// Capacitor's bridge. The scheme handler must be attached before the web
/// view exists, which is why this subclass overrides the configuration hook
/// instead of configuring anything after load.
class TurkifyViewController: CAPBridgeViewController {

    private let streamHandler = TurkifyStreamHandler()

    override func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let configuration = super.webViewConfiguration(for: instanceConfiguration)
        configuration.setURLSchemeHandler(streamHandler, forURLScheme: "turkifystream")
        return configuration
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(TurkifyPlugin())
        TurkifyNowPlaying.shared.attach(bridge: bridge)
    }
}
