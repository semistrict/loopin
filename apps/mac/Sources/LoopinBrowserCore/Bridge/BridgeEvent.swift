/// A Swift → JS event, delivered as `window.__loopinHost.emit(name, payload)`
/// (the event map in host-bridge.ts).
public enum BridgeEvent: Sendable, Equatable {
    case tabUpdated(tabId: TabID, change: TabChange, tab: TabInfo)
    case tabRemoved(tabId: TabID)
    case tabActivated(tabId: TabID)
    /// The user pressed Stop in the loopin overlay of the tab's page.
    case tabStopRequested(tabId: TabID)
    case storageChanged(keys: [String])

    public var name: String {
        switch self {
        case .tabUpdated: "tabs.updated"
        case .tabRemoved: "tabs.removed"
        case .tabActivated: "tabs.activated"
        case .tabStopRequested: "tabs.stopRequested"
        case .storageChanged: "storage.changed"
        }
    }

    public var payload: JSONValue {
        switch self {
        case .tabUpdated(let tabId, let change, let tab):
            ["tabId": .number(Double(tabId)), "changeInfo": change.json, "tab": tab.json]
        case .tabRemoved(let tabId), .tabActivated(let tabId), .tabStopRequested(let tabId):
            ["tabId": .number(Double(tabId))]
        case .storageChanged(let keys):
            ["keys": .array(keys.map(JSONValue.string))]
        }
    }
}
