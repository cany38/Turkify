import UIKit
import AVFoundation
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // The category has to be .playback before any media starts. WebKit takes
        // the background-playback assertion at the moment a media element begins
        // playing; if the session is still the default .soloAmbient then, the
        // assertion is never taken and the first backgrounding kills the sound.
        // Setting the category here does not activate the session, so another
        // app's music keeps playing until the user starts something in Turkify.
        // BUG #023: background audio capability comes from the category; the
        // session itself is activated only when playback actually begins.
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [])
        } catch {
            // Foreground playback is unaffected if this fails.
        }

        return true
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}
