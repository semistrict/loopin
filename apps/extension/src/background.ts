import {
  EXTENSION_STORE_URL,
  EncryptedRpcRequestSchema,
  base64UrlDecode,
  buildBrowserDeviceKeys,
  extractCertifiedCliPeer,
  formatKeyFingerprint,
  formatPairingToken,
  formatTabShareId,
  generatePairingSecret,
  openPairHelloEnvelope,
  openRpcRequestEnvelope,
  sealPairAckEnvelope,
  sealRpcResponseEnvelope,
  type CommandError,
  type EncryptedEnvelope,
  type EncryptedRpcResponse,
  type ExtensionToServerMessage,
  type RelayErrorCode,
} from "@loopin/protocol";
import {
  BouncerDeviceClient,
  BouncerError,
  deviceKeysFingerprint,
  mlDsaDeviceProofSigner,
  type BouncerAuthResult,
} from "@bouncer/client/device";
import { BouncerTokenClient } from "@bouncer/client/token";
import {
  classifyCommand,
  getGlobalVisualState,
  getRecentActivityKind,
  getTabVisualState,
  nextActivityExpiryDelayMs,
  recordCommandActivity,
  type InFlightActivity,
} from "./activity";
import {
  BACKEND_URL,
  BOUNCER_ISSUER,
  detectBrowserName,
  getOrCreateBrowserId,
  getOrCreateBrowserIdentity,
  isDeviceSession,
  readStorageState,
  saveAttachedTabs,
  saveBrowserPrefix,
  saveE2eeOnly,
  saveKnownCertifiedDevices,
  savePairedClients,
  savePendingDeviceLogin,
  savePendingPairing,
  saveSession,
  type DeviceSession,
  type ExtensionSession,
  type ExtensionStorageState,
  type KnownCertifiedDevice,
  type LocalAttachedTab,
  type PairedCliClient,
  type PendingDeviceLogin,
  type TabDescriptor,
} from "./storage";
import { clearPageOverlay, executeTabCommand, syncPageRecentActivity } from "./tab-actions";
import { applyToolbarIcon } from "./toolbar-icon";
import {
  buildWsUrl,
  extractUpgradeFromClose,
  parseServerFrame,
  type UpgradeRequiredInfo,
} from "./ws-protocol";

export type { UpgradeRequiredInfo };

export type WsConnectionStatus = "disconnected" | "connecting" | "connected";

export type PopupToBackgroundRequest =
  | { type: "get_state" }
  | { type: "auth_start_device" }
  | { type: "auth_cancel_device" }
  | { type: "auth_logout" }
  | { type: "tab_attach"; tab: TabDescriptor }
  | { type: "tab_detach"; tabId: number }
  | { type: "tab_detach_all" }
  | { type: "tab_detach_self" }
  | { type: "set_e2ee_only"; enabled: boolean }
  | { type: "pair_start" }
  | { type: "pair_cancel" }
  | { type: "pair_revoke"; keyId: string }
  | { type: "pair_revoke_all" }
  | { type: "dismiss_device_notices" };

export interface ActivePairingSnapshot {
  token: string;
  command: string;
  expiresAt: number;
}

export interface BackgroundStateSnapshot
  extends Omit<ExtensionStorageState, "pendingPairing"> {
  backendUrl: string;
  bouncerIssuer: string;
  mcpUrl: string;
  browserName: string;
  wsStatus: WsConnectionStatus;
  lastError: string | null;
  upgradeRequired: UpgradeRequiredInfo | null;
  deviceCertified: boolean;
  browserFingerprint: string | null;
  activePairing: ActivePairingSnapshot | null;
}

const DEFAULT_ACTION_TITLE = "loopin — Control Active Tab";
const HEARTBEAT_INTERVAL_MS = 20_000;
const RECONNECT_BASE_MS = 1_500;
const RECONNECT_MAX_MS = 30_000;
const PULSE_INTERVAL_MS = 450;
/** Refresh this long before the session's access token expires. */
const SESSION_REFRESH_MARGIN_MS = 60_000;
/** Renew the 24h Bouncer device certificate when under 1 hour remains. */
const CERT_REFRESH_MARGIN_MS = 60 * 60_000;
const PAIRING_TTL_MS = 5 * 60_000;
const MAX_PAIRING_FAILURES = 5;
const MAX_SEEN_ENVELOPES = 500;

const BROWSER_NAME = detectBrowserName();
const EXTENSION_VERSION =
  typeof chrome !== "undefined" && typeof chrome.runtime?.getManifest === "function"
    ? chrome.runtime.getManifest().version
    : "0.0.0";

/** Direct-to-Bouncer keyed device client (CORS *, zero host_permissions, signs device_cert). */
const deviceBouncer = new BouncerDeviceClient({
  clientId: BACKEND_URL,
  issuer: BOUNCER_ISSUER,
});

/** Legacy web-layer token client (only used to refresh/logout pre-0.6.0 TokenSessions). */
const legacyBouncer = new BouncerTokenClient({ appOrigin: BACKEND_URL });

/**
 * Whether Bouncer (through loopin's backend) refused the request for good: a denied, expired, or
 * ended login or session. Network failures and 5xx answers are worth retrying instead.
 */
function isRefusal(err: unknown): boolean {
  return err instanceof BouncerError && err.status !== undefined && err.status < 500;
}

let ws: WebSocket | null = null;
let wsStatus: WsConnectionStatus = "disconnected";
let lastError: string | null = null;
let upgradeRequired: UpgradeRequiredInfo | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let devicePollTimer: ReturnType<typeof setTimeout> | null = null;
let devicePollingActive = false;

/** Bounded FIFO set of recently processed encrypted envelope IDs to prevent replays. */
const seenEnvelopeIds = new Set<string>();

function recordSeenEnvelopeId(envelopeId: string): void {
  seenEnvelopeIds.add(envelopeId);
  if (seenEnvelopeIds.size > MAX_SEEN_ENVELOPES) {
    const oldest = seenEnvelopeIds.values().next().value;
    if (oldest !== undefined) seenEnvelopeIds.delete(oldest);
  }
}

function shouldKeepConnected(state: ExtensionStorageState): boolean {
  return Boolean(
    state.session &&
      (isDeviceSession(state.session) ||
        state.attachedTabs.length > 0 ||
        state.pairedClients.length > 0 ||
        state.pendingPairing !== null ||
        state.e2eeOnly),
  );
}

const inFlightByTab = new Map<number, InFlightActivity>();
let pulseTimer: ReturnType<typeof setInterval> | null = null;
let pulsePhase = 0;
let activityExpiryTimer: ReturnType<typeof setTimeout> | null = null;

function toWsUrl(session: ExtensionSession, browserId: string): string {
  return buildWsUrl(BACKEND_URL, session, browserId, EXTENSION_VERSION);
}

function sendWsMessage(message: ExtensionToServerMessage): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(message));
  return true;
}

function sendRelayError(envelopeId: string, code: RelayErrorCode, message: string): void {
  sendWsMessage({ type: "relay:error", envelopeId, code, message });
}

function clearTimers(): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function stopPulseTimer(): void {
  if (pulseTimer !== null) {
    clearInterval(pulseTimer);
    pulseTimer = null;
  }
}

function syncPulseTimer(): void {
  if (inFlightByTab.size > 0) {
    if (pulseTimer === null) {
      pulseTimer = setInterval(() => {
        pulsePhase = (pulsePhase + 1) % 2;
        void updateBadges();
      }, PULSE_INTERVAL_MS);
    }
  } else {
    stopPulseTimer();
    pulsePhase = 0;
  }
}

function scheduleActivityExpiry(tabs: LocalAttachedTab[], now: number): void {
  if (activityExpiryTimer !== null) {
    clearTimeout(activityExpiryTimer);
    activityExpiryTimer = null;
  }
  const delayMs = nextActivityExpiryDelayMs(tabs, now);
  if (delayMs === null) return;
  activityExpiryTimer = setTimeout(() => {
    activityExpiryTimer = null;
    void updateBadges();
  }, Math.min(delayMs + 100, 24 * 60 * 60 * 1000));
}

async function clearTabBadge(tabId: number): Promise<void> {
  try {
    await chrome.action.setBadgeText({ tabId, text: "" });
    await chrome.action.setTitle({ tabId, title: DEFAULT_ACTION_TITLE });
    await applyToolbarIcon(tabId, null, 0);
  } catch {
    // Tab may already be closed
  }
}

function tabAttachedMessage(tab: LocalAttachedTab): ExtensionToServerMessage {
  return {
    type: "tab:attached",
    tab: {
      tabId: tab.tabId,
      browserName: BROWSER_NAME,
      windowId: tab.windowId,
      url: tab.url,
      title: tab.title,
      activeTabGranted: tab.activeTabGranted,
    },
  };
}

async function setBadgeTextColorSafe(tabId: number | undefined, color: string): Promise<void> {
  if (typeof chrome.action.setBadgeTextColor !== "function") return;
  try {
    await chrome.action.setBadgeTextColor(tabId !== undefined ? { tabId, color } : { color });
  } catch {
    // Ignore unsupported or closed tab
  }
}

async function updateBadges(): Promise<void> {
  const { attachedTabs } = await readStorageState();
  const now = Date.now();

  if (attachedTabs.length === 0) {
    if (activityExpiryTimer !== null) {
      clearTimeout(activityExpiryTimer);
      activityExpiryTimer = null;
    }
    await chrome.action.setBadgeText({ text: "" });
    await chrome.action.setTitle({ title: DEFAULT_ACTION_TITLE });
    await applyToolbarIcon(undefined, null, 0);
    return;
  }

  const globalState = getGlobalVisualState(attachedTabs, wsStatus, inFlightByTab, now);
  if (globalState) {
    await chrome.action.setBadgeText({ text: globalState.badgeText });
    await chrome.action.setBadgeBackgroundColor({ color: globalState.badgeColor });
    await setBadgeTextColorSafe(undefined, "#ffffff");
    await chrome.action.setTitle({ title: globalState.title });
    await applyToolbarIcon(undefined, globalState.dot, pulsePhase);
  }

  for (const tab of attachedTabs) {
    const tabState = getTabVisualState(tab, wsStatus, inFlightByTab.get(tab.tabId), now);
    try {
      await chrome.action.setBadgeText({ tabId: tab.tabId, text: tabState.badgeText });
      await chrome.action.setBadgeBackgroundColor({ tabId: tab.tabId, color: tabState.badgeColor });
      await setBadgeTextColorSafe(tab.tabId, "#ffffff");
      await chrome.action.setTitle({ tabId: tab.tabId, title: tabState.title });
      await applyToolbarIcon(tab.tabId, tabState.dot, pulsePhase);
    } catch {
      // Tab may no longer exist
    }
  }

  scheduleActivityExpiry(attachedTabs, now);
}

function authResultToDeviceSession(result: BouncerAuthResult): DeviceSession {
  if (!result.deviceCert || !result.device || !result.refreshToken) {
    throw new Error("Bouncer response missing device certificate or refresh token");
  }
  return {
    kind: "device",
    user: result.user,
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    expiresAt: Date.now() + result.expiresIn * 1000,
    deviceCert: result.deviceCert,
    deviceId: result.device.deviceId,
    deviceCertExp: result.device.exp,
    fingerprint: result.device.fingerprint,
  };
}

let refreshInFlight: Promise<ExtensionSession | null> | null = null;

async function getValidSession(): Promise<ExtensionSession | null> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const state = await readStorageState();
    const session = state.session;
    if (!session) return null;

    if (isDeviceSession(session)) {
      const accessFresh = session.expiresAt - Date.now() > SESSION_REFRESH_MARGIN_MS;
      const certFresh = session.deviceCertExp * 1000 - Date.now() > CERT_REFRESH_MARGIN_MS;
      if (accessFresh && certFresh) {
        return session;
      }

      try {
        const identity = await getOrCreateBrowserIdentity();
        const deviceKeys = buildBrowserDeviceKeys(identity);
        const refreshed = await deviceBouncer.refresh({
          refreshToken: session.refreshToken,
          deviceKeys,
        });
        const nextSession = authResultToDeviceSession(refreshed);
        await saveSession(nextSession);
        sendWsMessage({ type: "peer:announce", deviceCert: nextSession.deviceCert });
        return nextSession;
      } catch (err) {
        if (isRefusal(err)) {
          await saveSession(null);
          lastError = "Your loopin device session ended. Please sign in again.";
        } else {
          lastError = "Unable to refresh your session. Please check your connection.";
        }
        return null;
      }
    }

    // Legacy pre-0.6.0 TokenSession
    if (session.refreshAt * 1000 - Date.now() > SESSION_REFRESH_MARGIN_MS) {
      return session;
    }

    try {
      const refreshed = await legacyBouncer.refresh(session.token);
      await saveSession(refreshed);
      return refreshed;
    } catch (err) {
      if (isRefusal(err)) {
        await saveSession(null);
        lastError = "Your loopin session has ended. Please sign in again.";
      } else {
        lastError = "Unable to refresh your session. Please check your connection.";
      }
      return null;
    }
  })();

  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}

function disconnectWebSocket(): void {
  clearTimers();
  reconnectAttempt = 0;
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.close(1000, "Client disconnect");
    } catch {
      // ignore close errors
    }
  }
  wsStatus = "disconnected";
  void updateBadges();
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return;
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** reconnectAttempt);
  reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void ensureWebSocketConnected();
  }, delay);
}

async function ensureWebSocketConnected(): Promise<void> {
  if (upgradeRequired) {
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const state = await readStorageState();
  if (!state.session) {
    disconnectWebSocket();
    return;
  }

  const validSession = await getValidSession();
  if (!validSession) {
    disconnectWebSocket();
    return;
  }

  const browserId = await getOrCreateBrowserId();

  wsStatus = "connecting";
  lastError = null;
  void updateBadges();

  const socket = new WebSocket(toWsUrl(validSession, browserId));
  ws = socket;

  socket.addEventListener("open", () => {
    if (ws !== socket) return;
    wsStatus = "connected";
    reconnectAttempt = 0;
    lastError = null;

    if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send("ping");
      }
      void (async () => {
        await updateBadges();
        const s = await readStorageState();
        if (
          s.session &&
          isDeviceSession(s.session) &&
          (s.session.deviceCertExp * 1000 - Date.now() <= CERT_REFRESH_MARGIN_MS ||
            s.session.expiresAt - Date.now() <= SESSION_REFRESH_MARGIN_MS)
        ) {
          await getValidSession();
        }
      })();
    }, HEARTBEAT_INTERVAL_MS);

    void (async () => {
      const current = await readStorageState();
      if (current.session && isDeviceSession(current.session)) {
        sendWsMessage({ type: "peer:announce", deviceCert: current.session.deviceCert });
      }
      if (current.e2eeOnly) {
        // Strict E2EE-only mode: never send plaintext tab metadata to Cloudflare.
        sendWsMessage({ type: "tabs:clear_plaintext" });
      } else {
        for (const tab of current.attachedTabs) {
          sendWsMessage(tabAttachedMessage(tab));
        }
      }
      await updateBadges();
    })();
  });

  socket.addEventListener("message", (event) => {
    if (ws !== socket) return;
    const frame = parseServerFrame(event.data, EXTENSION_VERSION);
    if (frame.kind === "pong" || frame.kind === "ignore") return;

    if (frame.kind === "unsupported_command") {
      sendWsMessage({
        type: "command:error",
        commandId: frame.commandId,
        ok: false,
        error: {
          code: "INVALID_COMMAND",
          message: frame.errorMessage,
        },
      });
      return;
    }

    const msg = frame.message;
    if (msg.type === "connected") {
      upgradeRequired = null;
      void saveBrowserPrefix(msg.browserPrefix);
    } else if (msg.type === "upgrade_required") {
      upgradeRequired = {
        minVersion: msg.minVersion,
        message: msg.message,
        upgradeUrl: msg.upgradeUrl ?? EXTENSION_STORE_URL,
      };
      lastError = null;
      clearTimers();
    } else if (msg.type === "command:dispatch") {
      void handleIncomingCommand(msg.commandId, msg.tabId, msg.command);
    } else if (msg.type === "relay:request") {
      void handleRelayRequest(msg.envelope);
    }
  });

  socket.addEventListener("close", (event) => {
    if (ws !== socket) return;
    ws = null;
    clearTimers();
    wsStatus = "disconnected";

    const closeUpgrade = extractUpgradeFromClose(event.code, event.reason);
    if (closeUpgrade) {
      if (!upgradeRequired) {
        upgradeRequired = closeUpgrade;
      }
      lastError = null;
      void updateBadges();
      return;
    }

    void updateBadges();

    if (upgradeRequired) {
      return;
    }

    void readStorageState().then((current) => {
      if (shouldKeepConnected(current)) {
        scheduleReconnect();
      }
    });
  });

  socket.addEventListener("error", () => {
    if (ws !== socket) return;
    lastError = "Unable to connect to loopin service.";
  });
}

async function updateTabRecord(
  tabId: number,
  updater: (tab: LocalAttachedTab) => LocalAttachedTab,
): Promise<LocalAttachedTab | null> {
  const { attachedTabs } = await readStorageState();
  let updated: LocalAttachedTab | null = null;
  const next = attachedTabs.map((t) => {
    if (t.tabId !== tabId) return t;
    updated = updater(t);
    return updated;
  });
  if (updated) {
    await saveAttachedTabs(next);
  }
  return updated;
}

async function runTrackedTabCommand(
  tabId: number,
  windowId: number | undefined,
  command: Parameters<typeof executeTabCommand>[2],
): Promise<Awaited<ReturnType<typeof executeTabCommand>>> {
  const { kind, label } = classifyCommand(command);
  const now = Date.now();

  const existingInFlight = inFlightByTab.get(tabId);
  inFlightByTab.set(tabId, {
    count: (existingInFlight?.count ?? 0) + 1,
    kind: existingInFlight?.kind === "mutation" ? "mutation" : kind,
    label,
    startedAt: now,
  });
  syncPulseTimer();

  await updateTabRecord(tabId, (tab) => ({
    ...tab,
    activity: recordCommandActivity(tab.activity, kind, label, now),
  }));
  await updateBadges();

  let outcome: Awaited<ReturnType<typeof executeTabCommand>>;
  try {
    outcome = await executeTabCommand(tabId, windowId, command);
  } finally {
    const current = inFlightByTab.get(tabId);
    if (current) {
      if (current.count <= 1) inFlightByTab.delete(tabId);
      else inFlightByTab.set(tabId, { ...current, count: current.count - 1 });
    }
    syncPulseTimer();
  }

  const completedAt = Date.now();
  if (outcome.ok) {
    if (outcome.result.type === "navigated") {
      const navUrl = outcome.result.url;
      await updateTabRecord(tabId, (t) => ({
        ...t,
        url: navUrl ?? t.url,
        activeTabGranted: false,
        activity: recordCommandActivity(t.activity, kind, label, completedAt),
      }));
    } else if (outcome.result.type === "snapshot") {
      const snap = outcome.result;
      await updateTabRecord(tabId, (t) => ({
        ...t,
        url: snap.url,
        title: snap.title,
        activeTabGranted: true,
        activity: recordCommandActivity(t.activity, kind, label, completedAt),
      }));
    } else {
      await updateTabRecord(tabId, (t) => ({
        ...t,
        activity: recordCommandActivity(t.activity, kind, label, completedAt),
      }));
    }
  } else if (outcome.error.code === "ACTIVE_TAB_REQUIRED") {
    await updateTabRecord(tabId, (t) => ({ ...t, activeTabGranted: false }));
  }

  await updateBadges();
  return outcome;
}

async function handleIncomingCommand(
  commandId: string,
  tabId: number,
  command: Parameters<typeof executeTabCommand>[2],
): Promise<void> {
  const state = await readStorageState();
  if (state.e2eeOnly) {
    sendWsMessage({
      type: "command:error",
      commandId,
      ok: false,
      error: {
        code: "E2EE_REQUIRED",
        message:
          "This browser is in end-to-end encrypted mode and refuses unencrypted hosted MCP commands. Use a paired loopin CLI instead.",
      },
    });
    return;
  }

  const target = state.attachedTabs.find((t) => t.tabId === tabId);
  const outcome = await runTrackedTabCommand(tabId, target?.windowId, command);

  if (outcome.ok) {
    sendWsMessage({
      type: "command:response",
      commandId,
      ok: true,
      result: outcome.result,
    });
    return;
  }

  sendWsMessage({
    type: "command:error",
    commandId,
    ok: false,
    error: outcome.error,
  });
}

async function detachTabById(tabId: number, clearOverlay = true): Promise<void> {
  const storage = await readStorageState();
  const hadTab = storage.attachedTabs.some((t) => t.tabId === tabId);
  inFlightByTab.delete(tabId);
  syncPulseTimer();

  if (hadTab) {
    const next = storage.attachedTabs.filter((t) => t.tabId !== tabId);
    await saveAttachedTabs(next);
    if (!storage.e2eeOnly) {
      sendWsMessage({ type: "tab:detached", tabId });
    }
  }
  if (clearOverlay) {
    void clearPageOverlay(tabId);
  }
  await clearTabBadge(tabId);
  await updateBadges();
}

// -----------------------------------------------------------------------------
// Post-Quantum End-to-End Encrypted Relay Handler
// -----------------------------------------------------------------------------

async function handleRelayRequest(envelope: EncryptedEnvelope): Promise<void> {
  if (seenEnvelopeIds.has(envelope.envelopeId)) {
    sendRelayError(envelope.envelopeId, "REPLAY_DETECTED", "Duplicate encrypted envelope rejected");
    return;
  }

  if (envelope.kind === "pair:hello") {
    await handlePairHello(envelope);
    return;
  }

  if (envelope.kind === "rpc:request") {
    await handleEncryptedRpc(envelope);
    return;
  }

  sendRelayError(
    envelope.envelopeId,
    "INVALID_ENVELOPE",
    `Unsupported relay request kind: ${envelope.kind}`,
  );
}

async function handlePairHello(envelope: EncryptedEnvelope): Promise<void> {
  const state = await readStorageState();
  const pending = state.pendingPairing;
  if (!pending) {
    sendRelayError(
      envelope.envelopeId,
      "PAIRING_NOT_ACTIVE",
      "Pairing is not active in this browser. Open the loopin popup and click Pair CLI first.",
    );
    return;
  }

  if (Date.now() > pending.expiresAt) {
    await savePendingPairing(null);
    sendRelayError(
      envelope.envelopeId,
      "PAIRING_EXPIRED",
      "The pairing code expired. Generate a new pairing code in the loopin popup.",
    );
    return;
  }

  if (!state.browserPrefix) {
    sendRelayError(
      envelope.envelopeId,
      "INVALID_ENVELOPE",
      "Browser has not finished connecting to the relay yet.",
    );
    return;
  }

  const browserIdentity = await getOrCreateBrowserIdentity();
  let opened: Awaited<ReturnType<typeof openPairHelloEnvelope>>;
  try {
    opened = await openPairHelloEnvelope({
      envelope,
      browserIdentity,
      pairingSecret: pending.pairingSecret,
    });
  } catch {
    const nextFailures = pending.failedAttempts + 1;
    if (nextFailures >= MAX_PAIRING_FAILURES) {
      await savePendingPairing(null);
    } else {
      await savePendingPairing({ ...pending, failedAttempts: nextFailures });
    }
    sendRelayError(
      envelope.envelopeId,
      "DECRYPTION_FAILED",
      "Pairing handshake verification failed. Check that the pairing token is current.",
    );
    return;
  }

  recordSeenEnvelopeId(envelope.envelopeId);
  // Single-use pairing secret: consume immediately before replying.
  await savePendingPairing(null);

  const fingerprint = await formatKeyFingerprint(opened.cliKeyId);
  const newClient: PairedCliClient = {
    keyId: opened.cliKeyId,
    signPublicKey: opened.cliSignPublicKey,
    name: opened.cliName,
    fingerprint,
    pairedAt: Date.now(),
  };

  const existingIdx = state.pairedClients.findIndex((c) => c.keyId === newClient.keyId);
  const nextClients =
    existingIdx >= 0
      ? state.pairedClients.map((c, i) => (i === existingIdx ? newClient : c))
      : [...state.pairedClients, newClient];
  await savePairedClients(nextClients);

  const ackEnvelope = await sealPairAckEnvelope({
    envelopeId: envelope.envelopeId,
    browserIdentity,
    cliKeyId: opened.cliKeyId,
    browserPrefix: state.browserPrefix,
    browserName: BROWSER_NAME,
    responseKey: opened.responseKey,
  });

  sendWsMessage({ type: "relay:response", envelope: ackEnvelope });
}

async function recordCertifiedDevice(
  deviceId: string,
  name: string,
  fingerprint: string,
): Promise<void> {
  const state = await readStorageState();
  const now = Date.now();
  const existing = state.knownCertifiedDevices.find((d) => d.deviceId === deviceId);
  const next: KnownCertifiedDevice[] = existing
    ? state.knownCertifiedDevices.map((d) =>
        d.deviceId === deviceId ? { ...d, name, fingerprint, lastSeenAt: now } : d,
      )
    : [
        ...state.knownCertifiedDevices,
        {
          deviceId,
          name,
          fingerprint,
          firstSeenAt: now,
          lastSeenAt: now,
          unseen: true,
        },
      ];
  await saveKnownCertifiedDevices(next);
}

async function handleEncryptedRpc(envelope: EncryptedEnvelope): Promise<void> {
  const state = await readStorageState();
  const browserIdentity = await getOrCreateBrowserIdentity();

  let cliSignPublicKey: string;
  let cliKeyId: string;
  let senderDeviceId: string | undefined;
  let recipientDeviceId: string | undefined;
  let certifiedPeerInfo: { deviceId: string; name: string; fingerprint: string } | null = null;

  if (envelope.senderCert) {
    // Zero-pairing Bouncer Device Certificate verification (offline via Bouncer JWKS).
    if (!state.session || !isDeviceSession(state.session)) {
      sendRelayError(
        envelope.envelopeId,
        "CERT_INVALID",
        "This browser is not signed in with a Bouncer device certificate. Sign out and sign in again in the loopin popup.",
      );
      return;
    }

    let cliPeer: Awaited<ReturnType<typeof extractCertifiedCliPeer>>;
    try {
      const verified = await deviceBouncer.verifyDeviceCert(envelope.senderCert, {
        expectedSub: state.session.user.sub,
      });
      cliPeer = await extractCertifiedCliPeer(verified);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid Bouncer device certificate";
      const code: RelayErrorCode = /expired/i.test(msg) ? "CERT_EXPIRED" : "CERT_INVALID";
      sendRelayError(envelope.envelopeId, code, msg);
      return;
    }

    if (
      cliPeer.keyId !== envelope.senderKeyId ||
      envelope.senderDeviceId !== cliPeer.deviceId ||
      envelope.recipientDeviceId !== state.session.deviceId
    ) {
      sendRelayError(
        envelope.envelopeId,
        "CERT_INVALID",
        "Encrypted envelope sender or recipient device_id does not match certified keys.",
      );
      return;
    }

    cliSignPublicKey = cliPeer.signPublicKey;
    cliKeyId = cliPeer.keyId;
    senderDeviceId = cliPeer.deviceId;
    recipientDeviceId = state.session.deviceId;
    certifiedPeerInfo = {
      deviceId: cliPeer.deviceId,
      name: cliPeer.deviceName,
      fingerprint: cliPeer.fingerprint,
    };
  } else {
    // Optional manual `lp2` out-of-band pairing fallback.
    const client = state.pairedClients.find((c) => c.keyId === envelope.senderKeyId);
    if (!client) {
      sendRelayError(
        envelope.envelopeId,
        "UNPAIRED_CLIENT",
        "This CLI is not authorized for this browser. Run 'loopin login' (with Bouncer device certificates) or 'loopin pair'.",
      );
      return;
    }
    cliSignPublicKey = client.signPublicKey;
    cliKeyId = client.keyId;
  }

  let opened: Awaited<ReturnType<typeof openRpcRequestEnvelope>>;
  try {
    opened = await openRpcRequestEnvelope({
      envelope,
      browserIdentity,
      cliSignPublicKey,
      expectedSenderKeyId: cliKeyId,
      expectedSenderDeviceId: senderDeviceId,
      expectedRecipientDeviceId: recipientDeviceId,
    });
  } catch {
    sendRelayError(
      envelope.envelopeId,
      "DECRYPTION_FAILED",
      "Encrypted RPC signature or ciphertext verification failed.",
    );
    return;
  }

  recordSeenEnvelopeId(envelope.envelopeId);

  if (certifiedPeerInfo) {
    await recordCertifiedDevice(
      certifiedPeerInfo.deviceId,
      certifiedPeerInfo.name,
      certifiedPeerInfo.fingerprint,
    );
  }

  const parsedRpc = EncryptedRpcRequestSchema.safeParse(opened.payload);
  let rpcResponse: EncryptedRpcResponse;

  if (!parsedRpc.success) {
    rpcResponse = {
      type: "tab:command:error",
      error: {
        code: "INVALID_COMMAND",
        message: parsedRpc.error.issues[0]?.message ?? "Invalid encrypted RPC payload",
      },
    };
  } else {
    rpcResponse = await executeEncryptedRpc(parsedRpc.data);
  }

  const resEnvelope = await sealRpcResponseEnvelope({
    envelopeId: envelope.envelopeId,
    browserIdentity,
    cliKeyId,
    senderDeviceId: recipientDeviceId,
    recipientDeviceId: senderDeviceId,
    kemCiphertextHashB64u: opened.kemCiphertextHashB64u,
    responseKey: opened.responseKey,
    payload: rpcResponse,
  });

  sendWsMessage({ type: "relay:response", envelope: resEnvelope });
}

async function executeEncryptedRpc(
  rpc: ReturnType<typeof EncryptedRpcRequestSchema.parse>,
): Promise<EncryptedRpcResponse> {
  const state = await readStorageState();
  const browserPrefix = state.browserPrefix ?? "0";

  if (rpc.type === "tabs:list") {
    return {
      type: "tabs:list",
      browserPrefix,
      browserName: BROWSER_NAME,
      tabs: state.attachedTabs.map((tab) => ({
        tabId: tab.tabId,
        shareId: formatTabShareId(browserPrefix, tab.tabId),
        windowId: tab.windowId,
        url: tab.url,
        title: tab.title,
        activeTabGranted: tab.activeTabGranted,
      })),
    };
  }

  let target: LocalAttachedTab | undefined;
  if (rpc.tabId !== undefined) {
    target = state.attachedTabs.find((t) => t.tabId === rpc.tabId);
  } else if (rpc.tabUrl !== undefined) {
    target =
      state.attachedTabs.find((t) => t.url === rpc.tabUrl && t.activeTabGranted) ??
      state.attachedTabs.find((t) => t.url === rpc.tabUrl);
  } else {
    target = state.attachedTabs.find((t) => t.activeTabGranted) ?? state.attachedTabs[0];
  }

  if (!target) {
    const error: CommandError = {
      code: "TAB_NOT_FOUND",
      message:
        rpc.tabId !== undefined
          ? `Tab ${formatTabShareId(browserPrefix, rpc.tabId)} is not shared in this browser.`
          : "No browser tab is shared. Open the loopin extension popup on a tab and switch it on.",
    };
    return { type: "tab:command:error", tabId: rpc.tabId, error };
  }

  if (rpc.command.type !== "browser_navigate" && !target.activeTabGranted) {
    return {
      type: "tab:command:error",
      tabId: target.tabId,
      error: {
        code: "ACTIVE_TAB_REQUIRED",
        message:
          "activeTab permission was revoked (for example after navigation). Ask the user to click the loopin extension icon once on the tab to resume access.",
      },
    };
  }

  const outcome = await runTrackedTabCommand(target.tabId, target.windowId, rpc.command);

  if (outcome.ok) {
    return {
      type: "tab:command:result",
      tabId: target.tabId,
      shareId: formatTabShareId(browserPrefix, target.tabId),
      result: outcome.result,
    };
  }

  return {
    type: "tab:command:error",
    tabId: target.tabId,
    error: outcome.error,
  };
}

// -----------------------------------------------------------------------------
// Bouncer RFC 8628 Device Login Polling
// -----------------------------------------------------------------------------

function stopDevicePolling(): void {
  devicePollingActive = false;
  if (devicePollTimer !== null) {
    clearTimeout(devicePollTimer);
    devicePollTimer = null;
  }
}

function scheduleNextDevicePoll(delayMs: number): void {
  if (!devicePollingActive) return;
  if (devicePollTimer !== null) clearTimeout(devicePollTimer);
  devicePollTimer = setTimeout(() => {
    devicePollTimer = null;
    void runDevicePollStep();
  }, delayMs);
}

async function runDevicePollStep(): Promise<void> {
  if (!devicePollingActive) return;
  const state = await readStorageState();
  const pending = state.pendingDeviceLogin;
  if (!pending) {
    stopDevicePolling();
    return;
  }

  if (Date.now() > pending.startedAt + pending.expiresIn * 1000) {
    await savePendingDeviceLogin(null);
    lastError = "Sign-in code expired. Please try again.";
    stopDevicePolling();
    return;
  }

  let nextDelayMs = Math.max(2, pending.interval) * 1000;

  try {
    const identity = await getOrCreateBrowserIdentity();
    const deviceKeys = buildBrowserDeviceKeys(identity);
    const poll = await deviceBouncer.pollDeviceLoginOnce({
      deviceCode: pending.deviceCode,
      intervalSec: pending.interval,
      deviceKeys,
    });
    if (poll.status === "approved") {
      const nextSession = authResultToDeviceSession(poll.result);
      await saveSession(nextSession);
      await savePendingDeviceLogin(null);
      lastError = null;
      stopDevicePolling();
      await ensureWebSocketConnected();
      return;
    }
    if (poll.intervalSec !== pending.interval) {
      // Bouncer asked to slow down: keep the longer interval for every later poll.
      await savePendingDeviceLogin({ ...pending, interval: poll.intervalSec });
      nextDelayMs = Math.max(2, poll.intervalSec) * 1000;
    }
  } catch (err) {
    if (isRefusal(err)) {
      lastError = err instanceof Error ? err.message : "Sign-in failed. Please try again.";
      await savePendingDeviceLogin(null);
      stopDevicePolling();
      return;
    }
    lastError = "Unable to complete sign-in. Retrying...";
  }

  scheduleNextDevicePoll(nextDelayMs);
}

async function startDeviceLogin(): Promise<PendingDeviceLogin> {
  const identity = await getOrCreateBrowserIdentity();
  const deviceKeys = buildBrowserDeviceKeys(identity);
  const res = await deviceBouncer.startDeviceLogin({
    deviceName: BROWSER_NAME,
    deviceKeys,
    signDeviceProof: mlDsaDeviceProofSigner("ML-DSA-87", base64UrlDecode(identity.signSecretKey)),
  });
  const deviceFingerprint = res.device_fingerprint ?? (await deviceKeysFingerprint(deviceKeys));
  const pending: PendingDeviceLogin = {
    deviceCode: res.device_code,
    userCode: res.user_code,
    verificationUri: res.verification_uri,
    verificationUriComplete: res.verification_uri_complete,
    expiresIn: res.expires_in,
    interval: res.interval,
    deviceFingerprint,
    startedAt: Date.now(),
  };

  await savePendingDeviceLogin(pending);
  lastError = null;

  await chrome.tabs.create({ url: pending.verificationUriComplete });

  devicePollingActive = true;
  scheduleNextDevicePoll(Math.max(2, pending.interval) * 1000);
  return pending;
}

// -----------------------------------------------------------------------------
// Tab Lifecycle Listeners (works without `tabs` permission)
// -----------------------------------------------------------------------------

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    inFlightByTab.delete(tabId);
    syncPulseTimer();
    const state = await readStorageState();
    if (!state.attachedTabs.some((t) => t.tabId === tabId)) return;

    const next = state.attachedTabs.filter((t) => t.tabId !== tabId);
    await saveAttachedTabs(next);
    if (!state.e2eeOnly) {
      sendWsMessage({ type: "tab:detached", tabId });
    }
    await updateBadges();
  })();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  void (async () => {
    const state = await readStorageState();
    const target = state.attachedTabs.find((t) => t.tabId === tabId);
    if (!target || !target.activeTabGranted) return;

    // Chrome keeps `activeTab` across same-origin navigations and only revokes it on
    // cross-origin navigations (or chrome:// pages). With zero host/`tabs` permissions,
    // Chrome exposes `tab.url` only while the grant is still live.
    if (changeInfo.status === "complete") {
      if (!tab.url) {
        await updateTabRecord(tabId, (t) => ({ ...t, activeTabGranted: false }));
        if (!state.e2eeOnly) {
          sendWsMessage({
            type: "tab:grant_revoked",
            tabId,
            reason: "cross_origin_navigation",
          });
        }
        await updateBadges();
        return;
      }

      const recent = getRecentActivityKind(target.activity, Date.now());
      if (recent) {
        void syncPageRecentActivity(tabId, recent.kind, recent.at, target.activity?.lastCommandLabel);
      }
    }

    if (
      tab.url &&
      (changeInfo.url !== undefined ||
        changeInfo.title !== undefined ||
        changeInfo.favIconUrl !== undefined ||
        changeInfo.status === "complete")
    ) {
      const nextUrl = tab.url ?? target.url;
      const nextTitle = tab.title ?? target.title;
      const nextFavIcon = tab.favIconUrl ?? target.favIconUrl;
      if (nextUrl !== target.url || nextTitle !== target.title || nextFavIcon !== target.favIconUrl) {
        const updated = await updateTabRecord(tabId, (t) => ({
          ...t,
          url: nextUrl,
          title: nextTitle,
          favIconUrl: nextFavIcon,
        }));
        if (updated && !state.e2eeOnly) {
          sendWsMessage(tabAttachedMessage(updated));
        }
      }
    }
  })();
});

// -----------------------------------------------------------------------------
// Popup & On-Page Stop RPC Message Handler
// -----------------------------------------------------------------------------

async function buildStateSnapshot(): Promise<BackgroundStateSnapshot> {
  const storage = await readStorageState();
  const { pendingPairing, ...rest } = storage;

  let browserFingerprint: string | null = null;
  let activePairing: ActivePairingSnapshot | null = null;

  if (storage.session) {
    const identity = await getOrCreateBrowserIdentity();
    browserFingerprint = isDeviceSession(storage.session)
      ? storage.session.fingerprint
      : await formatKeyFingerprint(identity.keyId);
    if (pendingPairing && storage.browserPrefix) {
      const token = formatPairingToken({
        browserPrefix: storage.browserPrefix,
        browserKeyId: identity.keyId,
        pairingSecret: pendingPairing.pairingSecret,
      });
      activePairing = {
        token,
        command: `loopin pair ${token}`,
        expiresAt: pendingPairing.expiresAt,
      };
    }
  }

  return {
    backendUrl: BACKEND_URL,
    bouncerIssuer: BOUNCER_ISSUER,
    mcpUrl: `${BACKEND_URL}/mcp`,
    browserName: BROWSER_NAME,
    ...rest,
    wsStatus,
    lastError,
    upgradeRequired,
    deviceCertified: isDeviceSession(storage.session),
    browserFingerprint,
    activePairing,
  };
}

async function handlePopupRequest(
  request: PopupToBackgroundRequest,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  switch (request.type) {
    case "get_state": {
      const storage = await readStorageState();
      if (storage.pendingDeviceLogin && !devicePollingActive) {
        devicePollingActive = true;
        scheduleNextDevicePoll(1_500);
      }
      if (storage.session && wsStatus === "disconnected") {
        void ensureWebSocketConnected();
      }
      return buildStateSnapshot();
    }

    case "auth_start_device": {
      await startDeviceLogin();
      return buildStateSnapshot();
    }

    case "auth_cancel_device": {
      stopDevicePolling();
      await savePendingDeviceLogin(null);
      return buildStateSnapshot();
    }

    case "auth_logout": {
      stopDevicePolling();
      inFlightByTab.clear();
      syncPulseTimer();
      const storage = await readStorageState();
      if (storage.session) {
        try {
          if (isDeviceSession(storage.session)) {
            await deviceBouncer.revoke(storage.session.refreshToken);
          } else {
            await legacyBouncer.logout(storage.session.token);
          }
        } catch {
          // Best-effort remote revocation
        }
      }
      for (const tab of storage.attachedTabs) {
        void clearPageOverlay(tab.tabId);
        await clearTabBadge(tab.tabId);
      }
      disconnectWebSocket();
      await saveSession(null);
      await saveBrowserPrefix(null);
      await savePendingDeviceLogin(null);
      await savePendingPairing(null);
      await saveKnownCertifiedDevices([]);
      await saveAttachedTabs([]);
      lastError = null;
      upgradeRequired = null;
      await updateBadges();
      return buildStateSnapshot();
    }

    case "tab_attach": {
      const storage = await readStorageState();
      if (!storage.session) {
        throw new Error("Sign in first to share a tab.");
      }

      const existingIdx = storage.attachedTabs.findIndex((t) => t.tabId === request.tab.tabId);
      const existing = existingIdx >= 0 ? storage.attachedTabs[existingIdx] : undefined;
      const attached: LocalAttachedTab = {
        ...request.tab,
        activeTabGranted: true,
        activity: existing?.activity,
      };
      const next =
        existingIdx >= 0
          ? storage.attachedTabs.map((t, i) => (i === existingIdx ? attached : t))
          : [...storage.attachedTabs, attached];

      await saveAttachedTabs(next);
      await ensureWebSocketConnected();
      if (!storage.e2eeOnly) {
        sendWsMessage(tabAttachedMessage(attached));
      }
      await updateBadges();
      return buildStateSnapshot();
    }

    case "tab_detach": {
      await detachTabById(request.tabId, true);
      return buildStateSnapshot();
    }

    case "tab_detach_self": {
      const senderTabId = sender.tab?.id;
      if (senderTabId !== undefined) {
        await detachTabById(senderTabId, false);
      }
      return { ok: true };
    }

    case "tab_detach_all": {
      inFlightByTab.clear();
      syncPulseTimer();
      const storage = await readStorageState();
      for (const tab of storage.attachedTabs) {
        if (!storage.e2eeOnly) {
          sendWsMessage({ type: "tab:detached", tabId: tab.tabId });
        }
        void clearPageOverlay(tab.tabId);
        await clearTabBadge(tab.tabId);
      }
      await saveAttachedTabs([]);
      await updateBadges();
      return buildStateSnapshot();
    }

    case "set_e2ee_only": {
      const storage = await readStorageState();
      await saveE2eeOnly(request.enabled);
      if (storage.session) {
        await ensureWebSocketConnected();
        if (request.enabled) {
          sendWsMessage({ type: "tabs:clear_plaintext" });
        } else {
          for (const tab of storage.attachedTabs) {
            sendWsMessage(tabAttachedMessage(tab));
          }
        }
      }
      return buildStateSnapshot();
    }

    case "pair_start": {
      const storage = await readStorageState();
      if (!storage.session) {
        throw new Error("Sign in first to pair a CLI.");
      }
      await getOrCreateBrowserIdentity();
      await ensureWebSocketConnected();
      const now = Date.now();
      await savePendingPairing({
        pairingSecret: generatePairingSecret(),
        createdAt: now,
        expiresAt: now + PAIRING_TTL_MS,
        failedAttempts: 0,
      });
      return buildStateSnapshot();
    }

    case "pair_cancel": {
      await savePendingPairing(null);
      return buildStateSnapshot();
    }

    case "pair_revoke": {
      const storage = await readStorageState();
      const next = storage.pairedClients.filter((c) => c.keyId !== request.keyId);
      await savePairedClients(next);
      return buildStateSnapshot();
    }

    case "pair_revoke_all": {
      await savePairedClients([]);
      return buildStateSnapshot();
    }

    case "dismiss_device_notices": {
      const storage = await readStorageState();
      const next = storage.knownCertifiedDevices.map((d) => ({ ...d, unseen: false }));
      await saveKnownCertifiedDevices(next);
      return buildStateSnapshot();
    }
  }
}

chrome.runtime.onMessage.addListener((message: PopupToBackgroundRequest, sender, sendResponse) => {
  void handlePopupRequest(message, sender)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  return true;
});

void (async () => {
  const storage = await readStorageState();
  await updateBadges();
  if (shouldKeepConnected(storage)) {
    await ensureWebSocketConnected();
  }
})();
