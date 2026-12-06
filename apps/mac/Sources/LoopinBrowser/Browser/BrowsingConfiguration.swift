import Foundation
import WebKit

/// Content worlds used in browsing tabs.
@MainActor
enum ContentWorlds {
    /// loopin's own world in browsing tabs, which page scripts cannot reach:
    /// it holds the stop-signal listener.
    static let loopin = WKContentWorld.world(name: "loopin")
    /// The browser's own helpers (favicon discovery), apart from the agent's world.
    static let browser = WKContentWorld.defaultClient
}

/// The configuration every browsing tab starts from. All tabs share one user
/// content controller (WebKit hands the opener's configuration to tabs opened
/// via `window.open`), which carries the stop-signal script and nothing that
/// reaches the bridge.
@MainActor
final class BrowsingConfiguration {
    let userContentController = WKUserContentController()

    init(stopSignal: StopSignal) {
        stopSignal.install(in: userContentController)
    }

    func make() -> WKWebViewConfiguration {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.userContentController = userContentController
        configuration.applicationNameForUserAgent = Self.applicationNameForUserAgent
        configuration.preferences.isElementFullscreenEnabled = true
        configuration.allowsAirPlayForMediaPlayback = true
        return configuration
    }

    /// Present as the installed Safari so sites serve their WebKit experience.
    static let applicationNameForUserAgent: String = {
        let safari = Bundle(url: URL(fileURLWithPath: "/Applications/Safari.app"))
        let version = safari?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "18.0"
        return "Version/\(version) Safari/605.1.15"
    }()
}
