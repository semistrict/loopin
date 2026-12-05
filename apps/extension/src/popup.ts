import {
  AGENT_OPTIONS,
  DEFAULT_AGENT_TARGET,
  buildAgentInstructions,
  isAgentTarget,
  type AgentTarget,
} from "./agent-instructions";
import type { BackgroundStateSnapshot, PopupToBackgroundRequest } from "./background";
import { readPreferredAgent, savePreferredAgent } from "./storage";

interface BgResponse<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

async function sendBg<T>(request: PopupToBackgroundRequest): Promise<T> {
  const response = (await chrome.runtime.sendMessage(request)) as BgResponse<T>;
  if (!response?.ok) {
    throw new Error(response?.error ?? "Extension background request failed");
  }
  return response.data as T;
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

const errorBanner = el<HTMLDivElement>("error-banner");
const viewSignedOut = el<HTMLElement>("view-signed-out");
const welcomeState = el<HTMLDivElement>("welcome-state");
const deviceState = el<HTMLDivElement>("device-state");
const loginBtn = el<HTMLButtonElement>("login-btn");
const deviceCode = el<HTMLDivElement>("device-code");
const deviceLink = el<HTMLAnchorElement>("device-link");
const cancelDeviceBtn = el<HTMLButtonElement>("cancel-device-btn");

const viewSignedIn = el<HTMLElement>("view-signed-in");
const liveStatus = el<HTMLDivElement>("live-status");
const liveLabel = el<HTMLSpanElement>("live-label");
const tabCard = el<HTMLDivElement>("tab-card");
const tabTitle = el<HTMLDivElement>("tab-title");
const tabHost = el<HTMLDivElement>("tab-host");
const restrictedNotice = el<HTMLDivElement>("restricted-notice");
const primaryTabBtn = el<HTMLButtonElement>("primary-tab-btn");
const sharedCopyGroup = el<HTMLDivElement>("shared-copy-group");
const stopTabBtn = el<HTMLButtonElement>("stop-tab-btn");
const tabFootnote = el<HTMLParagraphElement>("tab-footnote");

const sharedTabsSection = el<HTMLDetailsElement>("shared-tabs-section");
const sharedListTitle = el<HTMLSpanElement>("shared-list-title");
const sharedTabsList = el<HTMLUListElement>("shared-tabs-list");
const stopAllBtn = el<HTMLButtonElement>("stop-all-btn");

const agentSelect = el<HTMLSelectElement>("agent-select");
const copyInstructionsBtn = el<HTMLButtonElement>("copy-instructions-btn");
const connLabel = el<HTMLSpanElement>("conn-label");
const logoutBtn = el<HTMLButtonElement>("logout-btn");

let currentState: BackgroundStateSnapshot | null = null;
let currentActiveTab: chrome.tabs.Tab | null = null;
let pollRefreshTimer: ReturnType<typeof setInterval> | null = null;
let autoRegrantAttempted = false;
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

for (const option of AGENT_OPTIONS) {
  const optEl = document.createElement("option");
  optEl.value = option.id;
  optEl.textContent = option.label;
  agentSelect.append(optEl);
}
agentSelect.value = DEFAULT_AGENT_TARGET;

void readPreferredAgent().then((saved) => {
  if (isAgentTarget(saved)) {
    agentSelect.value = saved;
  }
});

function showError(message: string | null): void {
  if (!message) {
    errorBanner.classList.add("hidden");
    errorBanner.textContent = "";
    return;
  }
  errorBanner.textContent = message;
  errorBanner.classList.remove("hidden");
}

function isScriptableUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function formatHost(url?: string): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.host;
    }
    return parsed.protocol.replace(/:$/, "");
  } catch {
    return "";
  }
}

async function queryActiveTab(): Promise<chrome.tabs.Tab | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ?? null;
}

function manageDevicePollTimer(active: boolean): void {
  if (active && !pollRefreshTimer) {
    pollRefreshTimer = setInterval(() => {
      void refreshAll();
    }, 1_500);
  } else if (!active && pollRefreshTimer) {
    clearInterval(pollRefreshTimer);
    pollRefreshTimer = null;
  }
}

function renderSharedTabsList(state: BackgroundStateSnapshot): void {
  const activeTabId = currentActiveTab?.id;
  const otherTabs = state.attachedTabs.filter((t) => t.tabId !== activeTabId);

  if (otherTabs.length === 0) {
    sharedTabsSection.classList.add("hidden");
    sharedTabsSection.open = false;
    return;
  }

  const currentIsShared = Boolean(
    activeTabId && state.attachedTabs.some((t) => t.tabId === activeTabId),
  );
  sharedTabsSection.classList.remove("hidden");
  sharedListTitle.textContent = currentIsShared
    ? `Other shared tabs (${otherTabs.length})`
    : `Shared tabs (${otherTabs.length})`;
  sharedTabsList.innerHTML = "";

  for (const tab of otherTabs) {
    const li = document.createElement("li");
    li.className = "shared-item";

    const dot = document.createElement("span");
    dot.className = `shared-dot${tab.activeTabGranted ? "" : " paused"}`;

    const focusBtn = document.createElement("button");
    focusBtn.type = "button";
    focusBtn.className = "shared-item-btn";
    focusBtn.addEventListener("click", () => {
      void chrome.tabs.update(tab.tabId, { active: true });
    });

    const titleEl = document.createElement("span");
    titleEl.className = "shared-item-title";
    titleEl.textContent = tab.title || "Untitled tab";

    const hostEl = document.createElement("span");
    hostEl.className = "shared-item-host";
    hostEl.textContent = `${formatHost(tab.url) || "Tab"}${tab.activeTabGranted ? "" : " · paused"}`;

    focusBtn.append(titleEl, hostEl);

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "shared-remove-btn";
    removeBtn.title = "Stop sharing";
    removeBtn.textContent = "×";
    removeBtn.addEventListener("click", () => {
      void (async () => {
        const next = await sendBg<BackgroundStateSnapshot>({
          type: "tab_detach",
          tabId: tab.tabId,
        });
        renderState(next);
      })();
    });

    li.append(dot, focusBtn, removeBtn);
    sharedTabsList.append(li);
  }
}

function renderState(state: BackgroundStateSnapshot): void {
  currentState = state;
  showError(state.lastError);

  if (!state.session) {
    viewSignedOut.classList.remove("hidden");
    viewSignedIn.classList.add("hidden");

    if (state.pendingDeviceLogin) {
      welcomeState.classList.add("hidden");
      deviceState.classList.remove("hidden");
      deviceCode.textContent = state.pendingDeviceLogin.userCode;
      deviceLink.href = state.pendingDeviceLogin.verificationUriComplete;
    } else {
      welcomeState.classList.remove("hidden");
      deviceState.classList.add("hidden");
    }

    manageDevicePollTimer(Boolean(state.pendingDeviceLogin));
    return;
  }

  manageDevicePollTimer(false);
  viewSignedOut.classList.add("hidden");
  viewSignedIn.classList.remove("hidden");

  connLabel.textContent =
    state.wsStatus === "connected"
      ? `Connected · ${state.browserName}`
      : state.wsStatus === "connecting"
        ? "Connecting…"
        : "Offline";

  const active = currentActiveTab;
  const attachedTabs = state.attachedTabs;
  const currentEntry = active?.id
    ? attachedTabs.find((t) => t.tabId === active.id) ?? null
    : null;
  const canScriptCurrent = Boolean(active?.id && isScriptableUrl(active.url));

  tabTitle.textContent = active?.title || "Current tab";
  tabHost.textContent = formatHost(active?.url) || "Browser page";

  restrictedNotice.classList.add("hidden");
  tabCard.classList.remove("is-shared");

  if (!canScriptCurrent) {
    restrictedNotice.classList.remove("hidden");
    primaryTabBtn.classList.add("hidden");
    sharedCopyGroup.classList.add("hidden");
    stopTabBtn.classList.add("hidden");
    tabFootnote.classList.add("hidden");

    if (attachedTabs.length > 0) {
      const anyPaused = attachedTabs.some((t) => !t.activeTabGranted);
      liveStatus.className = anyPaused ? "status-chip paused" : "status-chip active";
      liveLabel.textContent = `${attachedTabs.length} shared`;
    } else {
      liveStatus.className = "status-chip";
      liveLabel.textContent = "Not sharing";
    }
    renderSharedTabsList(state);
    return;
  }

  tabFootnote.classList.remove("hidden");

  if (currentEntry && currentEntry.activeTabGranted) {
    tabCard.classList.add("is-shared");
    liveStatus.className = "status-chip active";
    liveLabel.textContent =
      attachedTabs.length > 1 ? `Sharing (${attachedTabs.length})` : "Sharing";
    primaryTabBtn.classList.add("hidden");
    sharedCopyGroup.classList.remove("hidden");
    stopTabBtn.classList.remove("hidden");
    tabFootnote.textContent =
      "Your agent can view and interact with this tab. Navigating pauses access automatically.";
  } else if (currentEntry && !currentEntry.activeTabGranted) {
    liveStatus.className = "status-chip paused";
    liveLabel.textContent = "Paused";
    primaryTabBtn.textContent = "Resume sharing";
    primaryTabBtn.classList.remove("hidden");
    sharedCopyGroup.classList.add("hidden");
    stopTabBtn.classList.remove("hidden");
    tabFootnote.textContent = "This tab navigated, so access was paused for your safety.";
  } else {
    if (attachedTabs.length > 0) {
      const anyPaused = attachedTabs.some((t) => !t.activeTabGranted);
      liveStatus.className = anyPaused ? "status-chip paused" : "status-chip active";
      liveLabel.textContent = `${attachedTabs.length} shared`;
    } else {
      liveStatus.className = "status-chip";
      liveLabel.textContent = "Not sharing";
    }
    primaryTabBtn.textContent = "Share this tab";
    primaryTabBtn.classList.remove("hidden");
    sharedCopyGroup.classList.add("hidden");
    stopTabBtn.classList.add("hidden");
    tabFootnote.textContent =
      "Share as many tabs as you like—even across browsers. Navigating pauses a tab until you click loopin again.";
  }

  renderSharedTabsList(state);
}

async function refreshAll(): Promise<void> {
  try {
    const [tab, state] = await Promise.all([
      queryActiveTab(),
      sendBg<BackgroundStateSnapshot>({ type: "get_state" }),
    ]);
    currentActiveTab = tab;

    const currentEntry = tab?.id ? state.attachedTabs.find((t) => t.tabId === tab.id) : undefined;
    if (
      !autoRegrantAttempted &&
      state.session &&
      tab?.id &&
      isScriptableUrl(tab.url) &&
      currentEntry &&
      !currentEntry.activeTabGranted
    ) {
      autoRegrantAttempted = true;
      const resumed = await sendBg<BackgroundStateSnapshot>({
        type: "tab_attach",
        tab: {
          tabId: tab.id,
          windowId: tab.windowId,
          url: tab.url,
          title: tab.title,
        },
      });
      renderState(resumed);
      return;
    }

    renderState(state);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

loginBtn.addEventListener("click", () => {
  void (async () => {
    try {
      showError(null);
      const state = await sendBg<BackgroundStateSnapshot>({ type: "auth_start_device" });
      renderState(state);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  })();
});

cancelDeviceBtn.addEventListener("click", () => {
  void (async () => {
    const state = await sendBg<BackgroundStateSnapshot>({ type: "auth_cancel_device" });
    renderState(state);
  })();
});

logoutBtn.addEventListener("click", () => {
  void (async () => {
    const state = await sendBg<BackgroundStateSnapshot>({ type: "auth_logout" });
    renderState(state);
  })();
});

primaryTabBtn.addEventListener("click", () => {
  void (async () => {
    try {
      const tab = await queryActiveTab();
      if (!tab?.id) throw new Error("No active tab available.");
      currentActiveTab = tab;
      const state = await sendBg<BackgroundStateSnapshot>({
        type: "tab_attach",
        tab: {
          tabId: tab.id,
          windowId: tab.windowId,
          url: tab.url,
          title: tab.title,
        },
      });
      renderState(state);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  })();
});

stopTabBtn.addEventListener("click", () => {
  void (async () => {
    if (!currentActiveTab?.id) return;
    const state = await sendBg<BackgroundStateSnapshot>({
      type: "tab_detach",
      tabId: currentActiveTab.id,
    });
    renderState(state);
  })();
});

stopAllBtn.addEventListener("click", () => {
  void (async () => {
    const state = await sendBg<BackgroundStateSnapshot>({ type: "tab_detach_all" });
    renderState(state);
  })();
});

agentSelect.addEventListener("change", () => {
  if (isAgentTarget(agentSelect.value)) {
    void savePreferredAgent(agentSelect.value);
  }
});

copyInstructionsBtn.addEventListener("click", () => {
  if (!currentState?.mcpUrl) return;
  const target: AgentTarget = isAgentTarget(agentSelect.value)
    ? agentSelect.value
    : DEFAULT_AGENT_TARGET;
  const targetTabId =
    currentActiveTab?.id && isScriptableUrl(currentActiveTab.url) ? currentActiveTab.id : null;
  const instructions = buildAgentInstructions(target, currentState.mcpUrl, targetTabId);
  void navigator.clipboard.writeText(instructions);
  copyInstructionsBtn.textContent = "Copied";
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copyInstructionsBtn.textContent = "Copy agent instructions";
    copyResetTimer = null;
  }, 1_500);
});

void refreshAll();
