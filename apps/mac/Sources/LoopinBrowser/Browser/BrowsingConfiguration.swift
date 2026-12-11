import Foundation
import WebKit

/// Content worlds used in browsing tabs.
@MainActor
enum ContentWorlds {
    /// The browser's own helpers (favicon discovery, subframe registration), apart from the agent's world.
    static let browser = WKContentWorld.defaultClient
}

/// Receives subframe registration messages from `ContentWorlds.browser` without exposing any
/// bridge to page scripts.
@MainActor
private final class SubframeMessageHandler: NSObject, WKScriptMessageHandler {
    var onSubframe: ((WKWebView, WKFrameInfo) -> Void)?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let webView = message.webView, !message.frameInfo.isMainFrame else { return }
        onSubframe?(webView, message.frameInfo)
    }
}

/// The configuration every browsing tab starts from. All tabs share one user
/// content controller (WebKit hands the opener's configuration to tabs opened
/// via `window.open`), which carries nothing that reaches the bridge.
@MainActor
final class BrowsingConfiguration {
    private static let frameHandlerName = "loopinFrames"
    private static let frameAnnouncementScript = """
        (() => {
          if (window === window.top) return;
          const announce = () => {
            try { window.webkit?.messageHandlers?.loopinFrames?.postMessage("ready"); } catch {}
          };
          announce();
          window.addEventListener("pageshow", announce);
        })();
        """

    let userContentController = WKUserContentController()
    private let subframeHandler = SubframeMessageHandler()

    /// Invoked whenever a subframe in any browsing tab registers its `WKFrameInfo`.
    var onSubframeRegistered: ((WKWebView, WKFrameInfo) -> Void)? {
        get { subframeHandler.onSubframe }
        set { subframeHandler.onSubframe = newValue }
    }

    init() {
        userContentController.add(subframeHandler, contentWorld: ContentWorlds.browser, name: Self.frameHandlerName)
        userContentController.addUserScript(WKUserScript(
            source: Self.frameAnnouncementScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false,
            in: ContentWorlds.browser
        ))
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
