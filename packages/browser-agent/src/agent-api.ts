/** Messages between the popup UI and the agent core, carried by the host's `AgentChannel`. */
import type { HandoffSessionResponse, SessionHandoffPayload } from "@loopin/protocol";
import type { UpgradeRequiredInfo } from "./core/ws-protocol";
import type { TabAccessModel, TabSharingModel } from "./platform";
import type { AgentState, PendingDeviceLogin, TabDescriptor } from "./state/store";

export type { UpgradeRequiredInfo };

export type WsConnectionStatus = "disconnected" | "connecting" | "connected";

export interface LastBrowsishHandoff {
  url: string;
  openUrl: string;
  seeded: HandoffSessionResponse["seeded"];
  warnings: string[];
  at: number;
}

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
  | { type: "dismiss_device_notices" }
  | { type: "browsish_auth_start" }
  | { type: "browsish_auth_cancel" }
  | { type: "browsish_auth_logout" }
  | { type: "browsish_handoff"; payload: SessionHandoffPayload }
  | { type: "browsish_handoff_tab"; tab: TabDescriptor; handoffId?: string };

/** Every request answers with the agent's state after handling it, or the reason it failed. */
export type AgentResponse = { ok: true; data: AgentStateSnapshot } | { ok: false; error: string };

export interface ActivePairingSnapshot {
  token: string;
  command: string;
  expiresAt: number;
}

export interface AgentStateSnapshot extends Omit<AgentState, "pendingPairing" | "browsishSession"> {
  backendUrl: string;
  bouncerIssuer: string;
  browsishUrl: string;
  browsishSignedIn: boolean;
  pendingBrowsishLogin: PendingDeviceLogin | null;
  lastBrowsishHandoff: LastBrowsishHandoff | null;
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
