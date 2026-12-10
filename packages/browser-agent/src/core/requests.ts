/** The popup's requests to the agent, each answered with a fresh state snapshot. */
import { formatKeyFingerprint, formatPairingToken, generatePairingSecret } from "@loopin/protocol";
import type { ActivePairingSnapshot, AgentRequest, AgentResponse, AgentStateSnapshot } from "../agent-api";
import { isDeviceSession } from "../state/store";
import type { BrowsishHandoff } from "./browsish";
import type { Connection } from "./connection";
import type { AgentContext } from "./context";
import type { DeviceLogin } from "./device-login";
import type { ActivityIndicators } from "./indicators";
import type { SessionManager } from "./session";
import type { SharedTabs } from "./shared-tabs";

const PAIRING_TTL_MS = 5 * 60_000;

export interface RequestHandler {
  handle(request: AgentRequest): Promise<AgentResponse>;
  snapshot(): Promise<AgentStateSnapshot>;
}

export function createRequestHandler(
  ctx: AgentContext,
  deps: {
    connection: Connection;
    session: SessionManager;
    deviceLogin: DeviceLogin;
    browsish: BrowsishHandoff;
    indicators: ActivityIndicators;
    sharedTabs: SharedTabs;
  },
): RequestHandler {
  const { store, config, platform } = ctx;
  const { connection, session, deviceLogin, browsish, indicators, sharedTabs } = deps;

  const snapshot = async (): Promise<AgentStateSnapshot> => {
    const state = await store.read();
    const { pendingPairing, browsishSession, ...rest } = state;

    let browserFingerprint: string | null = null;
    let activePairing: ActivePairingSnapshot | null = null;

    if (state.session) {
      const identity = await store.getOrCreateBrowserIdentity();
      browserFingerprint = isDeviceSession(state.session)
        ? state.session.fingerprint
        : await formatKeyFingerprint(identity.keyId);
      if (pendingPairing && state.browserPrefix) {
        const token = formatPairingToken({
          browserPrefix: state.browserPrefix,
          browserKeyId: identity.keyId,
          pairingSecret: pendingPairing.pairingSecret,
        });
        activePairing = { token, command: `loopin pair ${token}`, expiresAt: pendingPairing.expiresAt };
      }
    }

    return {
      backendUrl: config.backendUrl,
      bouncerIssuer: config.bouncerIssuer,
      browsishUrl: config.browsishUrl,
      browsishSignedIn: Boolean(browsishSession),
      lastBrowsishHandoff: browsish.lastHandoff,
      mcpUrl: `${config.backendUrl}/mcp`,
      browserName: platform.browserName,
      tabAccess: platform.tabAccess,
      tabSharing: platform.tabSharing,
      ...rest,
      wsStatus: connection.status,
      lastError: ctx.lastError,
      upgradeRequired: connection.upgradeRequired,
      deviceCertified: isDeviceSession(state.session),
      browserFingerprint,
      activePairing,
    };
  };

  const signOut = async (): Promise<void> => {
    deviceLogin.stop();
    await browsish.signOut();
    const state = await store.read();
    if (state.session) await session.revoke(state.session);
    connection.disconnect();
    // The session goes first: without it an `"everyTab"` host shares no newly opened tab, so
    // clearing the shared tabs leaves none behind.
    await store.saveSession(null);
    await sharedTabs.clear();
    await store.saveBrowserPrefix(null);
    await store.savePendingDeviceLogin(null);
    await store.savePendingPairing(null);
    await store.saveKnownCertifiedDevices([]);
    ctx.lastError = null;
    await indicators.refresh();
  };

  const setE2eeOnly = async (enabled: boolean): Promise<void> => {
    const { session: current } = await store.read();
    await store.saveE2eeOnly(enabled);
    if (!current) return;
    await connection.ensureConnected();
    await sharedTabs.announceAll();
  };

  const requireSession = async (message: string): Promise<void> => {
    if (!(await store.read()).session) throw new Error(message);
  };

  const requireChosenSharing = (): void => {
    if (platform.tabSharing === "everyTab") {
      throw new Error(`Every tab in ${platform.browserName} is shared; there is nothing to stop.`);
    }
  };

  /** Performs the request's side effects; the caller answers with a snapshot. */
  const perform = async (request: AgentRequest): Promise<void> => {
    switch (request.type) {
      case "get_state": {
        await deviceLogin.resumeIfPending();
        await browsish.resumeLoginIfPending();
        const { session: current } = await store.read();
        if (current && connection.status === "disconnected") void connection.ensureConnected();
        return;
      }
      case "auth_start_device":
        return deviceLogin.start();
      case "auth_cancel_device":
        return deviceLogin.cancel();
      case "auth_logout":
        return signOut();
      case "tab_attach":
        await requireSession("Sign in first to share a tab.");
        return sharedTabs.attach(request.tab);
      case "tab_detach":
        requireChosenSharing();
        return sharedTabs.detach(request.tabId, { clearOverlay: true });
      case "tab_detach_all":
        requireChosenSharing();
        return sharedTabs.detachAll();
      case "set_e2ee_only":
        return setE2eeOnly(request.enabled);
      case "pair_start": {
        await requireSession("Sign in first to pair a CLI.");
        await store.getOrCreateBrowserIdentity();
        await connection.ensureConnected();
        const now = Date.now();
        return store.savePendingPairing({
          pairingSecret: generatePairingSecret(),
          createdAt: now,
          expiresAt: now + PAIRING_TTL_MS,
          failedAttempts: 0,
        });
      }
      case "pair_cancel":
        return store.savePendingPairing(null);
      case "pair_revoke": {
        const { pairedClients } = await store.read();
        return store.savePairedClients(pairedClients.filter((c) => c.keyId !== request.keyId));
      }
      case "pair_revoke_all":
        return store.savePairedClients([]);
      case "dismiss_device_notices": {
        const { knownCertifiedDevices } = await store.read();
        return store.saveKnownCertifiedDevices(knownCertifiedDevices.map((d) => ({ ...d, unseen: false })));
      }
      case "browsish_auth_start":
        return browsish.startLogin();
      case "browsish_auth_cancel":
        return browsish.cancelLogin();
      case "browsish_auth_logout":
        return browsish.signOut();
      case "browsish_handoff":
        await browsish.handoff(request.payload);
        return;
      case "browsish_handoff_tab":
        await browsish.handoffTab(request.tab, request.handoffId);
        return;
    }
  };

  return {
    snapshot,
    async handle(request) {
      try {
        await perform(request);
        return { ok: true, data: await snapshot() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
