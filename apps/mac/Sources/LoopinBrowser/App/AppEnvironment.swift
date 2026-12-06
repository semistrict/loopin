import AppKit
import LoopinBrowserCore
import WebKit

/// The composition root: builds the browser, the internal pages and the
/// bridge, and wires them together.
@MainActor
final class AppEnvironment {
    static let bundleIdentifier = "com.semistrict.loopin.browser"

    let store: KeyValueStore
    let browser: Browser
    let pages: InternalPageFactory
    let agent = AgentHost()
    let broadcaster: BridgeEventBroadcaster
    let indicator: IndicatorController
    let popup: PopupController
    let clipboard = PasteboardClipboard()
    let router: BridgeRouter
    let windows: WindowCoordinator
    private let stopSignal = StopSignal()

    init(webRoot: URL, storageURL: URL) {
        store = KeyValueStore(fileURL: storageURL)
        let browser = Browser(configuration: BrowsingConfiguration(stopSignal: stopSignal))
        self.browser = browser
        pages = InternalPageFactory(webRoot: webRoot)
        broadcaster = BridgeEventBroadcaster(browser: browser)
        indicator = IndicatorController(browser: browser)
        popup = PopupController(factory: pages, broadcaster: broadcaster)
        router = BridgeRouter(storage: store, tabs: BrowserTabsService(browser: browser), indicator: indicator,
                              core: agent, popup: popup, clipboard: clipboard, events: broadcaster)
        popup.router = router
        windows = WindowCoordinator(browser: browser, indicator: indicator, popup: popup)
        pages.onOpenWebLink = { [weak self] url, source in self?.openWebLink(url, from: source) }
        stopSignal.onStop = { [weak self] webView in self?.userStoppedSharing(in: webView) }
    }

    /// Starts the agent page and opens the first window.
    func start() {
        agent.start(factory: pages, router: router)
        if let agentView = agent.webView {
            broadcaster.register(agentView)
        }
        browser.openWindow()
    }

    /// A web link an internal page opened (the popup's `target="_blank"` links): it opens in a new
    /// browsing tab, and the popover makes way for it, as an extension popup closes.
    private func openWebLink(_ url: URL, from source: WKWebView) {
        browser.openTabInFocusedWindow(url)
        if source === popup.webView {
            popup.closePopup()
        }
    }

    /// The overlay's Stop button: tell the agent core, which stops sharing the tab.
    private func userStoppedSharing(in webView: WKWebView) {
        guard let tab = browser.tab(for: webView) else { return }
        broadcaster.emit(.tabStopRequested(tabId: tab.id))
    }

    /// Where loopin's state (session, keys, shared tabs) lives across launches.
    static func defaultStorageURL() -> URL {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        return support.appendingPathComponent(bundleIdentifier).appendingPathComponent("storage.json")
    }
}
