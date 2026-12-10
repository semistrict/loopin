import { mountPopup, type AgentResponse } from "@loopin/browser-agent/popup";
import { queryActiveTab } from "./chrome-tabs";
import {
  checkChromeCookiePermission,
  clearPendingBrowsishHandoff,
  stagePendingBrowsishHandoff,
} from "./session-export";

mountPopup({
  brandIconUrl: "icons/icon-48.png",
  request: (request) => chrome.runtime.sendMessage<typeof request, AgentResponse>(request),
  getActiveTab: queryActiveTab,
  async showTab(tabId, windowId) {
    await chrome.tabs.update(tabId, { active: true });
    if (windowId !== undefined) await chrome.windows.update(windowId, { focused: true });
  },
  copyText: (text) => navigator.clipboard.writeText(text),
  async close() {
    window.close();
  },
  // The agent persists every state change (tabs, connection prefix, session).
  onStateChanged: (listener) => chrome.storage.local.onChanged.addListener(listener),
  browsishHandoff: {
    checkPermission: checkChromeCookiePermission,
    stagePendingHandoff: (handoffId, tab, pattern, siteDomain) =>
      stagePendingBrowsishHandoff({ handoffId, tab, pattern, siteDomain, stagedAt: Date.now() }),
    clearPendingHandoff: clearPendingBrowsishHandoff,
    requestPermission: (pattern) => chrome.permissions.request({ origins: [pattern] }),
  },
});
