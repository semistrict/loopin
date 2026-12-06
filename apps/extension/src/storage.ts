import type { BouncerUser } from "@bouncer/client/device";
import type { TokenSession } from "@bouncer/client/token";
import {
  BrowserIdentitySchema,
  generateBrowserIdentity,
  type BrowserIdentity,
} from "@loopin/protocol";
import type { TabActivity } from "./activity";

/** What the popup knows about a tab when the user shares it. */
export interface TabDescriptor {
  tabId: number;
  windowId?: number;
  url?: string;
  title?: string;
  /** Local-only; captured while activeTab is granted, never sent to the server. */
  favIconUrl?: string;
}

export interface LocalAttachedTab extends TabDescriptor {
  activeTabGranted: boolean;
  /** Local-only recent agent command timestamps for toolbar/popup indicators. */
  activity?: TabActivity;
}

/** Direct-to-Bouncer keyed device session (`@bouncer/client/device`), carrying a signed `deviceCert`. */
export interface DeviceSession {
  kind: "device";
  user: BouncerUser;
  accessToken: string;
  refreshToken: string;
  /** Access token expiry in epoch milliseconds. */
  expiresAt: number;
  /** Bouncer ML-DSA-65 signed device certificate (`bouncer-device-cert+jwt`). */
  deviceCert: string;
  /** Bouncer-derived stable `dev_...` ID for this browser+keys. */
  deviceId: string;
  /** Certificate expiry in Unix seconds. */
  deviceCertExp: number;
  /** 80-bit JCS fingerprint shown on Bouncer's approval & "Your devices" screens. */
  fingerprint: string;
}

export type ExtensionSession = DeviceSession | TokenSession;

export function isDeviceSession(session: ExtensionSession | null | undefined): session is DeviceSession {
  return Boolean(session && "kind" in session && session.kind === "device");
}

export interface PendingDeviceLogin {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
  /** JCS fingerprint matching Bouncer's `/device` approval confirmation prompt. */
  deviceFingerprint: string;
  startedAt: number;
}

/** A Bouncer-certified CLI device that has connected to this browser over zero-pairing PQ E2EE. */
export interface KnownCertifiedDevice {
  deviceId: string;
  name: string;
  fingerprint: string;
  firstSeenAt: number;
  lastSeenAt: number;
  /** True until the user dismisses the "New device connected" notice in the popup. */
  unseen: boolean;
}

/** A manually paired CLI (`lp2` out-of-band pairing fallback). */
export interface PairedCliClient {
  keyId: string;
  signPublicKey: string;
  name: string;
  fingerprint: string;
  pairedAt: number;
}

/** Short-lived one-time pairing secret held strictly locally (never sent to Cloudflare). */
export interface PendingPairing {
  pairingSecret: string;
  createdAt: number;
  expiresAt: number;
  failedAttempts: number;
}

export interface ExtensionStorageState {
  session: ExtensionSession | null;
  pendingDeviceLogin: PendingDeviceLogin | null;
  attachedTabs: LocalAttachedTab[];
  /** Share ID prefix the server assigned this browser for the signed-in user. */
  browserPrefix: string | null;
  /** When true, refuses plaintext hosted MCP commands and never sends tab metadata to Cloudflare. */
  e2eeOnly: boolean;
  pairedClients: PairedCliClient[];
  knownCertifiedDevices: KnownCertifiedDevice[];
  pendingPairing: PendingPairing | null;
}

const envVars = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;

export const BACKEND_URL = (envVars?.VITE_BACKEND_URL || "https://loopin.semistrict.com").replace(
  /\/+$/,
  "",
);

export const BOUNCER_ISSUER = (
  envVars?.VITE_BOUNCER_ISSUER || "https://bouncer.semistrict.com"
).replace(/\/+$/, "");

const STORAGE_KEYS = {
  session: "loopin_bouncer_session",
  /** Pre-cutover session (Bouncer ID + refresh tokens); Bouncer no longer accepts it. */
  legacySession: "loopin_session",
  pendingDeviceLogin: "loopin_pending_device_login",
  attachedTabs: "loopin_attached_tabs",
  legacyAttachedTab: "loopin_attached_tab",
  browserId: "loopin_browser_id",
  browserPrefix: "loopin_browser_prefix",
  e2eeIdentity: "loopin_e2ee_identity",
  e2eeOnly: "loopin_e2ee_only",
  pairedClients: "loopin_paired_clients",
  knownCertifiedDevices: "loopin_known_certified_devices",
  pendingPairing: "loopin_pending_pairing",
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
    STORAGE_KEYS.legacySession,
    STORAGE_KEYS.pendingDeviceLogin,
    STORAGE_KEYS.attachedTabs,
    STORAGE_KEYS.legacyAttachedTab,
    STORAGE_KEYS.browserPrefix,
    STORAGE_KEYS.e2eeOnly,
    STORAGE_KEYS.pairedClients,
    STORAGE_KEYS.knownCertifiedDevices,
    STORAGE_KEYS.pendingPairing,
  ]);

  let attachedTabs: LocalAttachedTab[] = [];
  if (Array.isArray(raw[STORAGE_KEYS.attachedTabs])) {
    attachedTabs = raw[STORAGE_KEYS.attachedTabs] as LocalAttachedTab[];
  } else if (raw[STORAGE_KEYS.legacyAttachedTab]) {
    attachedTabs = [raw[STORAGE_KEYS.legacyAttachedTab] as LocalAttachedTab];
    await chrome.storage.local.set({ [STORAGE_KEYS.attachedTabs]: attachedTabs });
    await chrome.storage.local.remove(STORAGE_KEYS.legacyAttachedTab);
  }

  if (raw[STORAGE_KEYS.legacySession] !== undefined) {
    await chrome.storage.local.remove(STORAGE_KEYS.legacySession);
  }

  let pendingPairing = (raw[STORAGE_KEYS.pendingPairing] as PendingPairing | undefined) ?? null;
  if (pendingPairing && Date.now() > pendingPairing.expiresAt) {
    pendingPairing = null;
    await chrome.storage.local.remove(STORAGE_KEYS.pendingPairing);
  }

  // Drop pre-0.6.0 pendingDeviceLogin entries (either token-mode lacking `deviceCode`,
  // or pre-0.3.0 entries lacking `deviceFingerprint`)
  let pendingDeviceLogin =
    (raw[STORAGE_KEYS.pendingDeviceLogin] as PendingDeviceLogin | undefined) ?? null;
  if (
    pendingDeviceLogin &&
    (typeof pendingDeviceLogin.deviceCode !== "string" ||
      typeof pendingDeviceLogin.deviceFingerprint !== "string")
  ) {
    pendingDeviceLogin = null;
    await chrome.storage.local.remove(STORAGE_KEYS.pendingDeviceLogin);
  }

  const pairedClients = Array.isArray(raw[STORAGE_KEYS.pairedClients])
    ? (raw[STORAGE_KEYS.pairedClients] as PairedCliClient[])
    : [];

  const knownCertifiedDevices = Array.isArray(raw[STORAGE_KEYS.knownCertifiedDevices])
    ? (raw[STORAGE_KEYS.knownCertifiedDevices] as KnownCertifiedDevice[])
    : [];

  return {
    session: (raw[STORAGE_KEYS.session] as ExtensionSession | undefined) ?? null,
    pendingDeviceLogin,
    attachedTabs,
    browserPrefix: (raw[STORAGE_KEYS.browserPrefix] as string | undefined) ?? null,
    e2eeOnly: raw[STORAGE_KEYS.e2eeOnly] === true,
    pairedClients,
    knownCertifiedDevices,
    pendingPairing,
  };
}

/** Random per-install ID; the server maps it to this browser's share ID prefix. */
export async function getOrCreateBrowserId(): Promise<string> {
  const raw = await chrome.storage.local.get(STORAGE_KEYS.browserId);
  const existing = raw[STORAGE_KEYS.browserId];
  if (typeof existing === "string") return existing;
  const created = crypto.randomUUID();
  await chrome.storage.local.set({ [STORAGE_KEYS.browserId]: created });
  return created;
}

let pendingBrowserIdentity: Promise<BrowserIdentity> | null = null;

/** Long-term post-quantum identity (ML-KEM-1024+P-384 + ML-DSA-87), persisted locally only. */
export async function getOrCreateBrowserIdentity(): Promise<BrowserIdentity> {
  if (pendingBrowserIdentity) return pendingBrowserIdentity;
  pendingBrowserIdentity = (async () => {
    const raw = await chrome.storage.local.get(STORAGE_KEYS.e2eeIdentity);
    const parsed = BrowserIdentitySchema.safeParse(raw[STORAGE_KEYS.e2eeIdentity]);
    if (parsed.success) return parsed.data;
    const created = await generateBrowserIdentity();
    await chrome.storage.local.set({ [STORAGE_KEYS.e2eeIdentity]: created });
    return created;
  })();
  try {
    return await pendingBrowserIdentity;
  } finally {
    pendingBrowserIdentity = null;
  }
}

export async function saveBrowserPrefix(prefix: string | null): Promise<void> {
  if (!prefix) {
    await chrome.storage.local.remove(STORAGE_KEYS.browserPrefix);
    return;
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.browserPrefix]: prefix });
}

export async function saveSession(session: ExtensionSession | null): Promise<void> {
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

export async function saveE2eeOnly(enabled: boolean): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.e2eeOnly]: enabled });
}

export async function savePairedClients(clients: PairedCliClient[]): Promise<void> {
  if (clients.length === 0) {
    await chrome.storage.local.remove(STORAGE_KEYS.pairedClients);
    return;
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.pairedClients]: clients });
}

export async function saveKnownCertifiedDevices(devices: KnownCertifiedDevice[]): Promise<void> {
  if (devices.length === 0) {
    await chrome.storage.local.remove(STORAGE_KEYS.knownCertifiedDevices);
    return;
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.knownCertifiedDevices]: devices });
}

export async function savePendingPairing(pending: PendingPairing | null): Promise<void> {
  if (!pending) {
    await chrome.storage.local.remove(STORAGE_KEYS.pendingPairing);
    return;
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.pendingPairing]: pending });
}
