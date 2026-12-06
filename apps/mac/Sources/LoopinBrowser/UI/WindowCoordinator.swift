import AppKit
import LoopinBrowserCore

/// Creates and tracks one `BrowserWindowController` per browser window.
@MainActor
final class WindowCoordinator: BrowserPresenter {
    private let indicator: IndicatorController
    private let popup: PopupController
    private var controllers: [WindowID: BrowserWindowController] = [:]
    private var observation: ObservationToken?

    init(browser: Browser, indicator: IndicatorController, popup: PopupController) {
        self.indicator = indicator
        self.popup = popup
        observation = browser.changes.add { [weak self] change in
            if case .windowClosed(let id) = change { self?.controllers[id] = nil }
        }
        browser.presenter = self
    }

    func controller(for id: WindowID) -> BrowserWindowController? { controllers[id] }

    func browser(_ browser: Browser, didOpenWindow window: BrowserWindowModel) {
        let controller = BrowserWindowController(model: window, browser: browser, indicator: indicator, popup: popup)
        controllers[window.id] = controller
        controller.showWindow(nil)
    }

    func browser(_ browser: Browser, nsWindowFor windowID: WindowID) -> NSWindow? {
        controllers[windowID]?.window
    }
}
