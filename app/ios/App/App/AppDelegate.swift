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
        // TurkifyNowPlaying sets the category too, but only once the web player
        // reports "playing" - by then the track is already loading. Setting it
        // here means it is right from launch.
        // BUG #023: Guarantee background audio capability and session activation at launch.
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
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
