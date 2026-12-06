import WebKit

/// Relays the in-page overlay's Stop button to Swift, which tells the agent
/// core with the `tabs.stopRequested` bridge event.
///
/// The overlay dispatches a DOM `CustomEvent` on `window` in the page world.
/// DOM events are shared across content worlds (JS globals are not), so a
/// listener installed in loopin's isolated world at document start observes
/// it and posts to a handler that exists only in that world: page scripts can
/// neither see nor call it. (A page can still dispatch the event itself, which
/// only ever stops sharing its own tab.)
@MainActor
final class StopSignal: NSObject, WKScriptMessageHandler {
    /// `STOP_EVENT_NAME` in packages/browser-agent/src/page/runtime-api.ts.
    static let eventName = "__loopin_user_stop__"
    static let handlerName = "loopinStop"

    /// Called with the web view whose page raised the stop event.
    var onStop: (@MainActor (WKWebView) -> Void)?

    func install(in userContentController: WKUserContentController) {
        let source = """
            (() => {
              const handler = window.webkit.messageHandlers.\(Self.handlerName);
              window.addEventListener("\(Self.eventName)", () => handler.postMessage(null));
            })();
            """
        userContentController.addUserScript(WKUserScript(
            source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: ContentWorlds.loopin))
        userContentController.add(self, contentWorld: ContentWorlds.loopin, name: Self.handlerName)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let webView = message.webView else { return }
        onStop?(webView)
    }
}
