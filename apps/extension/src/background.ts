import {
  EncryptedRpcRequestSchema,
  ServerToExtensionMessageSchema,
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
import { BouncerError, BouncerTokenClient, type TokenSession } from "@bouncer/client/token";
import {
  BACKEND_URL,
  detectBrowserName,
  getOrCreateBrowserId,
  getOrCreateBrowserIdentity,
  readStorageState,
  saveAttachedTabs,
  saveBrowserPrefix,
  saveE2eeOnly,
  savePairedClients,
  savePendingDeviceLogin,
  savePendingPairing,
  saveSession,
  type ExtensionStorageState,
  type LocalAttachedTab,
  type PairedCliClient,
  type PendingDeviceLogin,
  type TabDescriptor,
} from "./storage";
import { executeTabCommand } from "./tab-actions";

export type WsConnectionStatus = "disconnected" | "connecting" | "connected";

export type PopupToBackgroundRequest =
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
  | { type: "pair_revoke_all" };

export interface ActivePairingSnapshot {
  token: string;
  command: string;
  expiresAt: number;
}

export interface BackgroundStateSnapshot
  extends Omit<ExtensionStorageState, "pendingPairing"> {
  backendUrl: string;
  mcpUrl: string;
  browserName: string;
  wsStatus: WsConnectionStatus;
  lastError: string | null;
  browserFingerprint: string | null;
  activePairing: ActivePairingSnapshot | null;
}

const HEARTBEAT_INTERVAL_MS = 20_000;
const RECONNECT_BASE_MS = 1_500;
const RECONNECT_MAX_MS = 30_000;
/** Refresh this long before the session's `refreshAt`, after which the backend stops trusting it. */
const SESSION_REFRESH_MARGIN_MS = 60_000;
const PAIRING_TTL_MS = 5 * 60_000;
const MAX_PAIRING_FAILURES = 5;
const MAX_SEEN_ENVELOPES = 500;

const BROWSER_NAME = detectBrowserName();

/** loopin's backend serves the Bouncer SDK's token-mode routes (device login, refresh, logout). */
const bouncer = new BouncerTokenClient({ appOrigin: BACKEND_URL });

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
      (state.attachedTabs.length > 0 ||
        state.pairedClients.length > 0 ||
        state.pendingPairing !== null ||
        state.e2eeOnly),
  );
}

function toWsUrl(token: string, browserId: string): string {
  const url = new URL(`${BACKEND_URL}/ws`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("session_token", token);
  url.searchParams.set("browser", browserId);
  return url.toString();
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

async function clearTabBadge(tabId: number): Promise<void> {
  try {
    await chrome.action.setBadgeText({ tabId, text: "" });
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

async function updateBadges(): Promise<void> {
  const { attachedTabs } = await readStorageState();
  if (attachedTabs.length === 0) {
    await chrome.action.setBadgeText({ text: "" });
    return;
  }

  const anyPaused = attachedTabs.some((t) => !t.activeTabGranted);
  if (anyPaused) {
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
  } else if (wsStatus === "connected") {
    await chrome.action.setBadgeText({
      text: attachedTabs.length > 1 ? String(attachedTabs.length) : "ON",
    });
    await chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
  } else {
    await chrome.action.setBadgeText({ text: "..." });
    await chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
  }

  for (const tab of attachedTabs) {
    try {
      if (!tab.activeTabGranted) {
        await chrome.action.setBadgeText({ tabId: tab.tabId, text: "!" });
        await chrome.action.setBadgeBackgroundColor({ tabId: tab.tabId, color: "#d97706" });
      } else if (wsStatus === "connected") {
        await chrome.action.setBadgeText({ tabId: tab.tabId, text: "ON" });
        await chrome.action.setBadgeBackgroundColor({ tabId: tab.tabId, color: "#16a34a" });
      } else {
        await chrome.action.setBadgeText({ tabId: tab.tabId, text: "..." });
        await chrome.action.setBadgeBackgroundColor({ tabId: tab.tabId, color: "#64748b" });
      }
    } catch {
      // Tab may no longer exist
    }
  }
}

async function getValidSession(): Promise<TokenSession | null> {
  const state = await readStorageState();
  const session = state.session;
  if (!session) return null;

  if (session.refreshAt * 1000 - Date.now() > SESSION_REFRESH_MARGIN_MS) {
    return session;
  }

  try {
    const refreshed = await bouncer.refresh(session.token);
    await saveSession(refreshed);
    return refreshed;
  } catch (err) {
    if (isRefusal(err)) {
      // Bouncer refused the session (revoked, or from before a Bouncer upgrade): sign in again.
      await saveSession(null);
      lastError = "Your loopin session has ended. Please sign in again.";
    } else {
      lastError = "Unable to refresh your session. Please check your connection.";
    }
    return null;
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

  const socket = new WebSocket(toWsUrl(validSession.token, browserId));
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
    }, HEARTBEAT_INTERVAL_MS);

    void (async () => {
      const current = await readStorageState();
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
    if (typeof event.data !== "string") return;
    if (event.data === "pong") return;

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(event.data);
    } catch {
      return;
    }

    const parsed = ServerToExtensionMessageSchema.safeParse(parsedJson);
    if (!parsed.success) return;

    const msg = parsed.data;
    if (msg.type === "connected") {
      void saveBrowserPrefix(msg.browserPrefix);
    } else if (msg.type === "command:dispatch") {
      void handleIncomingCommand(msg.commandId, msg.tabId, msg.command);
    } else if (msg.type === "relay:request") {
      void handleRelayRequest(msg.envelope);
    }
  });

  socket.addEventListener("close", () => {
    if (ws !== socket) return;
    ws = null;
    clearTimers();
    wsStatus = "disconnected";
    void updateBadges();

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

async function applyTabCommandOutcome(
  tabId: number,
  attachedTabs: LocalAttachedTab[],
  outcome: Awaited<ReturnType<typeof executeTabCommand>>,
): Promise<void> {
  const target = attachedTabs.find((t) => t.tabId === tabId);
  if (!target) return;

  if (outcome.ok) {
    if (outcome.result.type === "navigated") {
      const nextUrl = outcome.result.url;
      const next = attachedTabs.map((t) =>
        t.tabId === tabId
          ? { ...t, url: nextUrl ?? t.url, activeTabGranted: false }
          : t,
      );
      await saveAttachedTabs(next);
      await updateBadges();
    } else if (outcome.result.type === "snapshot") {
      const snap = outcome.result;
      const next = attachedTabs.map((t) =>
        t.tabId === tabId ? { ...t, url: snap.url, title: snap.title } : t,
      );
      await saveAttachedTabs(next);
    }
    return;
  }

  if (outcome.error.code === "ACTIVE_TAB_REQUIRED") {
    const next = attachedTabs.map((t) =>
      t.tabId === tabId ? { ...t, activeTabGranted: false } : t,
    );
    await saveAttachedTabs(next);
    await updateBadges();
  }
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
  const outcome = await executeTabCommand(tabId, target?.windowId, command);
  await applyTabCommandOutcome(tabId, state.attachedTabs, outcome);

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

async function handleEncryptedRpc(envelope: EncryptedEnvelope): Promise<void> {
  const state = await readStorageState();
  const client = state.pairedClients.find((c) => c.keyId === envelope.senderKeyId);
  if (!client) {
    sendRelayError(
      envelope.envelopeId,
      "UNPAIRED_CLIENT",
      "This CLI is not paired with this browser. Run 'loopin pair' using a pairing code from the loopin popup.",
    );
    return;
  }

  const browserIdentity = await getOrCreateBrowserIdentity();
  let opened: Awaited<ReturnType<typeof openRpcRequestEnvelope>>;
  try {
    opened = await openRpcRequestEnvelope({
      envelope,
      browserIdentity,
      cliSignPublicKey: client.signPublicKey,
      expectedSenderKeyId: client.keyId,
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
    cliKeyId: client.keyId,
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

  const outcome = await executeTabCommand(target.tabId, target.windowId, rpc.command);
  await applyTabCommandOutcome(target.tabId, state.attachedTabs, outcome);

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
    const poll = await bouncer.pollDeviceLoginOnce({
      deviceToken: pending.deviceToken,
      interval: pending.interval,
    });
    if (poll.status === "approved") {
      await saveSession(poll.session);
      await savePendingDeviceLogin(null);
      lastError = null;
      stopDevicePolling();
      await ensureWebSocketConnected();
      return;
    }
    if (poll.interval !== pending.interval) {
      // Bouncer asked to slow down: keep the longer interval for every later poll.
      await savePendingDeviceLogin({ ...pending, interval: poll.interval });
      nextDelayMs = Math.max(2, poll.interval) * 1000;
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
  const pending: PendingDeviceLogin = {
    ...(await bouncer.startDeviceLogin()),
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

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  void (async () => {
    const state = await readStorageState();
    const target = state.attachedTabs.find((t) => t.tabId === tabId);
    if (!target) return;

    if (changeInfo.status === "loading" && target.activeTabGranted) {
      const next = state.attachedTabs.map((t) =>
        t.tabId === tabId
          ? { ...t, url: changeInfo.url ?? t.url, activeTabGranted: false }
          : t,
      );
      await saveAttachedTabs(next);
      if (!state.e2eeOnly) {
        sendWsMessage({
          type: "tab:grant_revoked",
          tabId,
          reason: "tab_navigated",
        });
      }
      await updateBadges();
    }
  })();
});

// -----------------------------------------------------------------------------
// Popup RPC Message Handler
// -----------------------------------------------------------------------------

async function buildStateSnapshot(): Promise<BackgroundStateSnapshot> {
  const storage = await readStorageState();
  const { pendingPairing, ...rest } = storage;

  let browserFingerprint: string | null = null;
  let activePairing: ActivePairingSnapshot | null = null;

  if (storage.session) {
    const identity = await getOrCreateBrowserIdentity();
    browserFingerprint = await formatKeyFingerprint(identity.keyId);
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
    mcpUrl: `${BACKEND_URL}/mcp`,
    browserName: BROWSER_NAME,
    ...rest,
    wsStatus,
    lastError,
    browserFingerprint,
    activePairing,
  };
}

async function handlePopupRequest(request: PopupToBackgroundRequest): Promise<unknown> {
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
      const storage = await readStorageState();
      if (storage.session) {
        try {
          await bouncer.logout(storage.session.token);
        } catch {
          // Best-effort remote revocation
        }
      }
      for (const tab of storage.attachedTabs) {
        await clearTabBadge(tab.tabId);
      }
      disconnectWebSocket();
      await saveSession(null);
      await saveBrowserPrefix(null);
      await savePendingDeviceLogin(null);
      await savePendingPairing(null);
      await saveAttachedTabs([]);
      lastError = null;
      await updateBadges();
      return buildStateSnapshot();
    }

    case "tab_attach": {
      const storage = await readStorageState();
      if (!storage.session) {
        throw new Error("Sign in first to share a tab.");
      }

      const existingIdx = storage.attachedTabs.findIndex((t) => t.tabId === request.tab.tabId);
      const attached: LocalAttachedTab = { ...request.tab, activeTabGranted: true };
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
      const storage = await readStorageState();
      const next = storage.attachedTabs.filter((t) => t.tabId !== request.tabId);
      await saveAttachedTabs(next);
      if (!storage.e2eeOnly) {
        sendWsMessage({ type: "tab:detached", tabId: request.tabId });
      }
      await clearTabBadge(request.tabId);
      await updateBadges();
      return buildStateSnapshot();
    }

    case "tab_detach_all": {
      const storage = await readStorageState();
      for (const tab of storage.attachedTabs) {
        if (!storage.e2eeOnly) {
          sendWsMessage({ type: "tab:detached", tabId: tab.tabId });
        }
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
  }
}

chrome.runtime.onMessage.addListener((message: PopupToBackgroundRequest, _sender, sendResponse) => {
  void handlePopupRequest(message)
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
