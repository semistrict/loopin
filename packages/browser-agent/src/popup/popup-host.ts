import type { AgentRequest, AgentResponse } from "../agent-api";
import type { TabInfo } from "../platform";

/** What the page showing the popup provides (Chrome: the action popup; Mac: a popover web view). */
export interface PopupHost {
  /** URL of the 48px loopin icon shown in the header, resolvable from the popup page. */
  readonly brandIconUrl: string;
  /** Sends a request to the agent core (its `AgentChannel.onRequest` handler) and returns the answer. */
  request(request: AgentRequest): Promise<AgentResponse>;
  /** The tab the popup was opened over: the active tab of the current window. */
  getActiveTab(): Promise<TabInfo | null>;
  /** Brings a shared tab to the front: selects it and focuses its window. */
  showTab(tabId: number, windowId?: number): Promise<void>;
  /** Puts `text` on the system clipboard (called from a click on a Copy button). */
  copyText(text: string): Promise<void>;
  /** Dismisses the popup (after the share link is copied, so the user can paste it). */
  close(): Promise<void>;
  /** Calls `listener` whenever the agent's persisted state changes, so the popup re-renders. */
  onStateChanged(listener: () => void): void;
}
