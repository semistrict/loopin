import {
  DeviceLoginPollResponseSchema,
  DeviceLoginStartResponseSchema,
  ServerToExtensionMessageSchema,
  type AuthSessionPayload,
  type ExtensionToServerMessage,
} from "@loopin/protocol";
import {
  BACKEND_URL,
  detectBrowserName,
  getOrCreateBrowserId,
  readStorageState,
  saveAttachedTabs,
  saveBrowserPrefix,
  savePendingDeviceLogin,
  saveSession,
  type ExtensionStorageState,
  type LocalAttachedTab,
  type TabDescriptor,
  type PendingDeviceLogin,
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
  | { type: "tab_detach_all" };

export interface BackgroundStateSnapshot extends ExtensionStorageState {
  backendUrl: string;
  mcpUrl: string;
  browserName: string;
  wsStatus: WsConnectionStatus;
  lastError: string | null;
}

const HEARTBEAT_INTERVAL_MS = 20_000;
const RECONNECT_BASE_MS = 1_500;
const RECONNECT_MAX_MS = 30_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;

const BROWSER_NAME = detectBrowserName();

let ws: WebSocket | null = null;
let wsStatus: WsConnectionStatus = "disconnected";
let lastError: string | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let devicePollTimer: ReturnType<typeof setTimeout> | null = null;
let devicePollingActive = false;

function toWsUrl(token: string, browserId: string): string {
  const url = new URL(`${BACKEND_URL}/ws`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("token", token);
  url.searchParams.set("browser", browserId);
  return url.toString();
}

function sendWsMessage(message: ExtensionToServerMessage): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(message));
  return true;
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

async function getValidSession(): Promise<AuthSessionPayload | null> {
  const state = await readStorageState();
  const session = state.session;
  if (!session) return null;

  if (session.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
    return session;
  }

  if (!session.refreshToken) {
    await saveSession(null);
    return null;
  }

  try {
    const res = await fetch(`${BACKEND_URL}/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: session.refreshToken }),
    });
    if (!res.ok) {
      if (res.status === 400 || res.status === 401) {
        // Bouncer rejected the refresh token (invalid_grant), e.g. after it revoked old sessions.
        await saveSession(null);
        lastError = "Your loopin session has ended. Please sign in again.";
      }
      return null;
    }
    const data = (await res.json()) as { session?: AuthSessionPayload };
    if (!data.session) return null;
    await saveSession(data.session);
    return data.session;
  } catch {
    lastError = "Unable to refresh your session. Please check your connection.";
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

  const socket = new WebSocket(toWsUrl(validSession.idToken, browserId));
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
      for (const tab of current.attachedTabs) {
        sendWsMessage(tabAttachedMessage(tab));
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
    }
  });

  socket.addEventListener("close", () => {
    if (ws !== socket) return;
    ws = null;
    clearTimers();
    wsStatus = "disconnected";
    void updateBadges();

    void readStorageState().then((current) => {
      if (current.session && current.attachedTabs.length > 0) {
        scheduleReconnect();
      }
    });
  });

  socket.addEventListener("error", () => {
    if (ws !== socket) return;
    lastError = "Unable to connect to loopin service.";
  });
}

async function handleIncomingCommand(
  commandId: string,
  tabId: number,
  command: Parameters<typeof executeTabCommand>[2],
): Promise<void> {
  const { attachedTabs } = await readStorageState();
  const target = attachedTabs.find((t) => t.tabId === tabId);
  const outcome = await executeTabCommand(tabId, target?.windowId, command);

  if (outcome.ok) {
    if (outcome.result.type === "navigated" && target) {
      const next = attachedTabs.map((t) =>
        t.tabId === tabId
          ? { ...t, url: outcome.result.type === "navigated" ? (outcome.result.url ?? t.url) : t.url, activeTabGranted: false }
          : t,
      );
      await saveAttachedTabs(next);
      await updateBadges();
    } else if (outcome.result.type === "snapshot" && target) {
      const snap = outcome.result;
      const next = attachedTabs.map((t) =>
        t.tabId === tabId ? { ...t, url: snap.url, title: snap.title } : t,
      );
      await saveAttachedTabs(next);
    }
    sendWsMessage({
      type: "command:response",
      commandId,
      ok: true,
      result: outcome.result,
    });
    return;
  }

  if (outcome.error.code === "ACTIVE_TAB_REQUIRED" && target) {
    const next = attachedTabs.map((t) =>
      t.tabId === tabId ? { ...t, activeTabGranted: false } : t,
    );
    await saveAttachedTabs(next);
    await updateBadges();
  }

  sendWsMessage({
    type: "command:error",
    commandId,
    ok: false,
    error: outcome.error,
  });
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
    const res = await fetch(`${BACKEND_URL}/auth/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceCode: pending.deviceCode }),
    });

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const msg =
        typeof data.message === "string" ? data.message : `Sign-in failed (${res.status})`;
      lastError = msg;
      await savePendingDeviceLogin(null);
      stopDevicePolling();
      return;
    }

    const parsed = DeviceLoginPollResponseSchema.parse(data);
    if (parsed.status === "complete") {
      await saveSession(parsed.session);
      await savePendingDeviceLogin(null);
      lastError = null;
      stopDevicePolling();
      await ensureWebSocketConnected();
      return;
    }

    if (parsed.status === "slow_down") {
      nextDelayMs += 2_000;
    }
  } catch {
    lastError = "Unable to complete sign-in. Retrying...";
  }

  scheduleNextDevicePoll(nextDelayMs);
}

async function startDeviceLogin(): Promise<PendingDeviceLogin> {
  const res = await fetch(`${BACKEND_URL}/auth/device/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const msg =
      typeof data.message === "string" ? data.message : `Could not start sign-in (${res.status})`;
    throw new Error(msg);
  }

  const parsed = DeviceLoginStartResponseSchema.parse(data);
  const pending: PendingDeviceLogin = {
    ...parsed,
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
    const { attachedTabs } = await readStorageState();
    if (!attachedTabs.some((t) => t.tabId === tabId)) return;

    const next = attachedTabs.filter((t) => t.tabId !== tabId);
    await saveAttachedTabs(next);
    sendWsMessage({ type: "tab:detached", tabId });
    await updateBadges();
  })();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  void (async () => {
    const { attachedTabs } = await readStorageState();
    const target = attachedTabs.find((t) => t.tabId === tabId);
    if (!target) return;

    if (changeInfo.status === "loading" && target.activeTabGranted) {
      const next = attachedTabs.map((t) =>
        t.tabId === tabId
          ? { ...t, url: changeInfo.url ?? t.url, activeTabGranted: false }
          : t,
      );
      await saveAttachedTabs(next);
      sendWsMessage({
        type: "tab:grant_revoked",
        tabId,
        reason: "tab_navigated",
      });
      await updateBadges();
    }
  })();
});

// -----------------------------------------------------------------------------
// Popup RPC Message Handler
// -----------------------------------------------------------------------------

async function buildStateSnapshot(): Promise<BackgroundStateSnapshot> {
  const storage = await readStorageState();
  return {
    backendUrl: BACKEND_URL,
    mcpUrl: `${BACKEND_URL}/mcp`,
    browserName: BROWSER_NAME,
    ...storage,
    wsStatus,
    lastError,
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
          await fetch(`${BACKEND_URL}/auth/logout`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              refreshToken: storage.session.refreshToken,
              idTokenHint: storage.session.idToken,
            }),
          });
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
      sendWsMessage(tabAttachedMessage(attached));
      await updateBadges();
      return buildStateSnapshot();
    }

    case "tab_detach": {
      const storage = await readStorageState();
      const next = storage.attachedTabs.filter((t) => t.tabId !== request.tabId);
      await saveAttachedTabs(next);
      sendWsMessage({ type: "tab:detached", tabId: request.tabId });
      await clearTabBadge(request.tabId);
      await updateBadges();
      return buildStateSnapshot();
    }

    case "tab_detach_all": {
      const storage = await readStorageState();
      for (const tab of storage.attachedTabs) {
        sendWsMessage({ type: "tab:detached", tabId: tab.tabId });
        await clearTabBadge(tab.tabId);
      }
      await saveAttachedTabs([]);
      await updateBadges();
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
  if (storage.session && storage.attachedTabs.length > 0) {
    await ensureWebSocketConnected();
  }
})();
