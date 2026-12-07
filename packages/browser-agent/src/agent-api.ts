/** Messages between the popup UI and the agent core, carried by the host's `AgentChannel`. */
import type { UpgradeRequiredInfo } from "./core/ws-protocol";
import type { TabAccessModel, TabSharingModel } from "./platform";
import type { AgentState, TabDescriptor } from "./state/store";

export type { UpgradeRequiredInfo };

export type WsConnectionStatus = "disconnected" | "connecting" | "connected";

export type AgentRequest =
  | { type: "get_state" }
  | { type: "auth_start_device" }
  | { type: "auth_cancel_device" }
  | { type: "auth_logout" }
  | { type: "tab_attach"; tab: TabDescriptor }
  | { type: "tab_detach"; tabId: number }
  | { type: "tab_detach_all" }
  | { type: "set_e2ee_only"; enabled: boolean }
  | { type: "pair_start" }
  | { type: "pair_cancel" }
  | { type: "pair_revoke"; keyId: string }
  | { type: "pair_revoke_all" }
  | { type: "dismiss_device_notices" };

/** Every request answers with the agent's state after handling it, or the reason it failed. */
export type AgentResponse = { ok: true; data: AgentStateSnapshot } | { ok: false; error: string };

export interface ActivePairingSnapshot {
  token: string;
  command: string;
  expiresAt: number;
}

export interface AgentStateSnapshot extends Omit<AgentState, "pendingPairing"> {
  backendUrl: string;
  bouncerIssuer: string;
  mcpUrl: string;
  browserName: string;
  tabAccess: TabAccessModel;
  tabSharing: TabSharingModel;
  wsStatus: WsConnectionStatus;
  lastError: string | null;
  /** Set while the backend refuses this loopin release; the popup asks the user to update. */
  upgradeRequired: UpgradeRequiredInfo | null;
  deviceCertified: boolean;
  browserFingerprint: string | null;
  activePairing: ActivePairingSnapshot | null;
}
