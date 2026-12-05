import {
  generateTabShareId,
  isValidTabShareId,
  type AuthSessionPayload,
  type DeviceLoginStartResponse,
} from "@loopin/protocol";

export interface LocalAttachedTab {
  tabId: number;
  shareId: string;
  windowId?: number;
  url?: string;
  title?: string;
  activeTabGranted: boolean;
}

export interface PendingDeviceLogin extends DeviceLoginStartResponse {
  startedAt: number;
}

export interface ExtensionStorageState {
  session: AuthSessionPayload | null;
  pendingDeviceLogin: PendingDeviceLogin | null;
  attachedTabs: LocalAttachedTab[];
}

export const BACKEND_URL = (
  (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env
    ?.VITE_BACKEND_URL || "https://loopin.semistrict.com"
).replace(/\/+$/, "");

const STORAGE_KEYS = {
  session: "loopin_session",
  pendingDeviceLogin: "loopin_pending_device_login",
  attachedTabs: "loopin_attached_tabs",
  legacyAttachedTab: "loopin_attached_tab",
} as const;

export function detectBrowserName(): string {
  const nav = globalThis.navigator as Navigator & {
    brave?: unknown;
    userAgentData?: { brands?: Array<{ brand: string }> };
  };
  if (nav?.brave) return "Brave";
  const brands = nav?.userAgentData?.brands?.map((b) => b.brand.toLowerCase()) ?? [];
  if (brands.some((b) => b.includes("brave"))) return "Brave";
  if (brands.some((b) => b.includes("edge"))) return "Edge";
  if (brands.some((b) => b.includes("opera"))) return "Opera";
  if (brands.some((b) => b.includes("vivaldi"))) return "Vivaldi";
  if (brands.some((b) => b.includes("google chrome"))) return "Chrome";

  const ua = nav?.userAgent ?? "";
  if (ua.includes("Edg/")) return "Edge";
  if (ua.includes("OPR/")) return "Opera";
  if (ua.includes("Vivaldi/")) return "Vivaldi";
  if (ua.includes("Chrome/")) return "Chrome";
  return "Chromium";
}

export async function readStorageState(): Promise<ExtensionStorageState> {
  const raw = await chrome.storage.local.get([
    STORAGE_KEYS.session,
    STORAGE_KEYS.pendingDeviceLogin,
    STORAGE_KEYS.attachedTabs,
    STORAGE_KEYS.legacyAttachedTab,
  ]);

  let attachedTabs: LocalAttachedTab[] = [];
  let needsSave = false;
  if (Array.isArray(raw[STORAGE_KEYS.attachedTabs])) {
    attachedTabs = raw[STORAGE_KEYS.attachedTabs] as LocalAttachedTab[];
  } else if (raw[STORAGE_KEYS.legacyAttachedTab]) {
    attachedTabs = [raw[STORAGE_KEYS.legacyAttachedTab] as LocalAttachedTab];
    needsSave = true;
    await chrome.storage.local.remove(STORAGE_KEYS.legacyAttachedTab);
  }

  attachedTabs = attachedTabs.map((tab) => {
    if (typeof tab.shareId === "string" && isValidTabShareId(tab.shareId)) {
      return tab;
    }
    needsSave = true;
    return { ...tab, shareId: generateTabShareId() };
  });

  if (needsSave) {
    await chrome.storage.local.set({ [STORAGE_KEYS.attachedTabs]: attachedTabs });
  }

  return {
    session: (raw[STORAGE_KEYS.session] as AuthSessionPayload | undefined) ?? null,
    pendingDeviceLogin:
      (raw[STORAGE_KEYS.pendingDeviceLogin] as PendingDeviceLogin | undefined) ?? null,
    attachedTabs,
  };
}

export async function saveSession(session: AuthSessionPayload | null): Promise<void> {
  if (!session) {
    await chrome.storage.local.remove(STORAGE_KEYS.session);
    return;
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.session]: session });
}

export async function savePendingDeviceLogin(pending: PendingDeviceLogin | null): Promise<void> {
  if (!pending) {
    await chrome.storage.local.remove(STORAGE_KEYS.pendingDeviceLogin);
    return;
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.pendingDeviceLogin]: pending });
}

export async function saveAttachedTabs(tabs: LocalAttachedTab[]): Promise<void> {
  if (tabs.length === 0) {
    await chrome.storage.local.remove(STORAGE_KEYS.attachedTabs);
    return;
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.attachedTabs]: tabs });
}
