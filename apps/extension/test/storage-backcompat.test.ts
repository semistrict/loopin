/**
 * Verifies that upgrading the Chrome extension from EVERY prior Chrome Web Store release
 * (`0.1.0` through `0.7.0`) preserves valid local state (browser ID, prefix, sessions, PQ
 * identity, paired CLIs, attached tabs) and cleanly drops obsolete pre-cutover state.
 */
import { generateBrowserIdentity } from "@loopin/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getRecentActivityKind, getTabVisualState } from "../src/activity";
import {
  getOrCreateBrowserId,
  getOrCreateBrowserIdentity,
  isDeviceSession,
  readStorageState,
} from "../src/storage";

function installMockChromeStorage(initial: Record<string, unknown>) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const local = {
    async get(keys?: string | string[] | Record<string, unknown> | null) {
      if (keys == null) return Object.fromEntries(store.entries());
      const keyList = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
      const out: Record<string, unknown> = {};
      for (const k of keyList) {
        if (store.has(k)) out[k] = store.get(k);
      }
      return out;
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    },
    async remove(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        store.delete(k);
      }
    },
  };
  (globalThis as unknown as { chrome: unknown }).chrome = { storage: { local } };
  return store;
}

describe("Chrome Web Store upgrade storage backwards compatibility", () => {
  const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;

  beforeEach(() => {
    installMockChromeStorage({});
  });

  afterEach(() => {
    if (prevChrome === undefined) {
      delete (globalThis as unknown as { chrome?: unknown }).chrome;
    } else {
      (globalThis as unknown as { chrome?: unknown }).chrome = prevChrome;
    }
  });

  it("upgrades CWS 0.1.0 storage (legacy loopin_session, single loopin_attached_tab, pre-0.6.0 pendingDeviceLogin)", async () => {
    const store = installMockChromeStorage({
      loopin_session: {
        idToken: "eyJ_legacy_id_token",
        refreshToken: "rt_legacy",
        expiresAt: Date.now() + 3600_000,
        user: { sub: "usr_010" },
      },
      loopin_attached_tab: {
        tabId: 12,
        windowId: 1,
        url: "https://example.com/",
        title: "Example 0.1.0",
        activeTabGranted: true,
      },
      loopin_pending_device_login: {
        deviceCode: "dc_old_010",
        userCode: "OLD-010",
        verificationUri: "https://bouncer.semistrict.com/device",
        verificationUriComplete: "https://bouncer.semistrict.com/device?code=OLD-010",
        expiresIn: 600,
        interval: 5,
        startedAt: Date.now(),
        // No deviceFingerprint in 0.1.0
      },
    });

    const state = await readStorageState();
    expect(state.session).toBeNull();
    expect(store.has("loopin_session")).toBe(false);
    expect(state.pendingDeviceLogin).toBeNull();
    expect(store.has("loopin_pending_device_login")).toBe(false);
    expect(state.attachedTabs).toEqual([
      {
        tabId: 12,
        windowId: 1,
        url: "https://example.com/",
        title: "Example 0.1.0",
        activeTabGranted: true,
      },
    ]);
    expect(store.has("loopin_attached_tab")).toBe(false);
    expect(store.has("loopin_attached_tabs")).toBe(true);
  });

  it("upgrades CWS 0.2.0 storage (drops loopin_session, keeps browserId, browserPrefix, attachedTabs)", async () => {
    const browserId = crypto.randomUUID();
    const store = installMockChromeStorage({
      loopin_session: { idToken: "eyJ_020", refreshToken: "rt_020", expiresAt: Date.now() + 3600_000 },
      loopin_browser_id: browserId,
      loopin_browser_prefix: "k",
      loopin_attached_tabs: [
        { tabId: 22, windowId: 1, url: "https://v020.example/", title: "v0.2.0", activeTabGranted: true },
      ],
    });

    const state = await readStorageState();
    expect(state.session).toBeNull();
    expect(store.has("loopin_session")).toBe(false);
    expect(state.browserPrefix).toBe("k");
    expect(await getOrCreateBrowserId()).toBe(browserId);
    expect(state.attachedTabs).toHaveLength(1);
    expect(state.attachedTabs[0]?.tabId).toBe(22);
  });

  it("upgrades CWS 0.3.0 storage (preserves TokenSession, drops token-mode pendingDeviceLogin lacking deviceCode)", async () => {
    const tokenSession = {
      token: "bws1.token_mode_session_030",
      refreshAt: Math.floor(Date.now() / 1000) + 3600,
      user: {
        sub: "usr_030",
        role: "member",
        roles: ["member"],
        permissions: [],
        appRole: "member",
        isAdmin: false,
        waitlisted: false,
      },
    };
    const store = installMockChromeStorage({
      loopin_bouncer_session: tokenSession,
      loopin_pending_device_login: {
        deviceToken: "bws1.pending_device_030",
        userCode: "TOK-030",
        verificationUri: "https://bouncer.semistrict.com/device",
        verificationUriComplete: "https://bouncer.semistrict.com/device?code=TOK-030",
        expiresIn: 600,
        interval: 5,
        startedAt: Date.now(),
      },
      loopin_browser_id: "11111111-1111-4111-8111-111111111111",
      loopin_browser_prefix: "m",
      loopin_attached_tabs: [
        { tabId: 30, windowId: 1, url: "https://v030.example/", title: "v0.3.0", activeTabGranted: true },
      ],
    });

    const state = await readStorageState();
    expect(state.session).toEqual(tokenSession);
    expect(isDeviceSession(state.session)).toBe(false);
    expect(state.pendingDeviceLogin).toBeNull();
    expect(store.has("loopin_pending_device_login")).toBe(false);
    expect(state.browserPrefix).toBe("m");
    expect(state.e2eeOnly).toBe(false);
    expect(state.pairedClients).toEqual([]);
    expect(state.knownCertifiedDevices).toEqual([]);
  });

  it("upgrades CWS 0.4.0 / 0.5.0 / 0.5.1 storage (preserves TokenSession, PQ BrowserIdentity with 32-byte seed, pairedClients, e2eeOnly, pre-done activity)", async () => {
    const identity = await generateBrowserIdentity();
    // 32-byte hybrid KEM root seed is 43 base64url chars (fixed in 0.5.1, must stay valid forever)
    expect(identity.kemSecretKey.length).toBe(43);
    const now = Date.now();

    installMockChromeStorage({
      loopin_bouncer_session: {
        token: "bws1.session_051",
        refreshAt: Math.floor(now / 1000) + 3600,
        user: {
          sub: "usr_051",
          role: "member",
          roles: ["member"],
          permissions: [],
          appRole: "member",
          isAdmin: false,
          waitlisted: false,
        },
      },
      loopin_browser_prefix: "p",
      loopin_e2ee_identity: identity,
      loopin_e2ee_only: true,
      loopin_paired_clients: [
        {
          keyId: "cli_key_040",
          signPublicKey: "pub_040",
          name: "old-laptop",
          fingerprint: "1111-2222-3333-4444",
          pairedAt: now - 10_000,
        },
      ],
      loopin_attached_tabs: [
        {
          tabId: 50,
          windowId: 1,
          url: "https://v050.example/",
          title: "v0.5.0 Tab",
          activeTabGranted: true,
          // 0.5.0 activity shape (before 0.7.0 added lastDoneAt / lastDoneMessage)
          activity: {
            lastQueryAt: now - 5_000,
            lastCommandAt: now - 5_000,
            lastCommandKind: "query",
            lastCommandLabel: "Reading page",
          },
        },
      ],
    });

    const state = await readStorageState();
    expect(state.e2eeOnly).toBe(true);
    expect(state.pairedClients).toHaveLength(1);
    expect(state.pairedClients[0]?.keyId).toBe("cli_key_040");

    // Existing PQ identity must be reused, NOT regenerated!
    const loadedIdentity = await getOrCreateBrowserIdentity();
    expect(loadedIdentity).toEqual(identity);

    // Pre-0.7.0 activity records render without error in 0.7.0+ activity helpers
    const tab = state.attachedTabs[0]!;
    expect(getRecentActivityKind(tab.activity, now)).toEqual({ kind: "query", at: now - 5_000 });
    expect(getTabVisualState(tab, "connected", undefined, now).badgeText).toBe("QRY");
  });

  it("upgrades CWS 0.6.0 / 0.6.1 / 0.7.0 storage (preserves DeviceSession, knownCertifiedDevices, device-cert pendingDeviceLogin, done activity)", async () => {
    const now = Date.now();
    const deviceSession = {
      kind: "device" as const,
      user: {
        sub: "usr_070",
        role: "member",
        roles: ["member"],
        permissions: [],
        appRole: "member",
        isAdmin: false,
        waitlisted: false,
      },
      accessToken: "bat_070",
      refreshToken: "brt_070",
      expiresAt: now + 3600_000,
      deviceCert: "cert.payload.sig",
      deviceId: "dev_browser_070",
      deviceCertExp: Math.floor(now / 1000) + 86400,
      fingerprint: "aaaa-bbbb-cccc-dddd-eeee",
    };
    const pendingDeviceLogin = {
      deviceCode: "dc_060",
      userCode: "CERT-060",
      verificationUri: "https://bouncer.semistrict.com/device",
      verificationUriComplete: "https://bouncer.semistrict.com/device?code=CERT-060",
      expiresIn: 600,
      interval: 5,
      deviceFingerprint: "aaaa-bbbb-cccc-dddd-eeee",
      startedAt: now,
    };

    installMockChromeStorage({
      loopin_bouncer_session: deviceSession,
      loopin_pending_device_login: pendingDeviceLogin,
      loopin_browser_prefix: "z",
      loopin_known_certified_devices: [
        {
          deviceId: "dev_cli_060",
          name: "work-mac",
          fingerprint: "1234-5678-90ab-cdef-0000",
          firstSeenAt: now - 60_000,
          lastSeenAt: now - 1_000,
          unseen: false,
        },
      ],
      loopin_attached_tabs: [
        {
          tabId: 70,
          windowId: 1,
          url: "https://v070.example/",
          title: "v0.7.0 Tab",
          activeTabGranted: true,
          activity: {
            lastDoneAt: now - 2_000,
            lastDoneMessage: "Token created",
            lastCommandAt: now - 2_000,
            lastCommandKind: "done",
            lastCommandLabel: "Token created",
          },
        },
      ],
    });

    const state = await readStorageState();
    expect(isDeviceSession(state.session)).toBe(true);
    expect(state.session).toEqual(deviceSession);
    expect(state.pendingDeviceLogin).toEqual(pendingDeviceLogin);
    expect(state.knownCertifiedDevices).toHaveLength(1);
    expect(state.knownCertifiedDevices[0]?.deviceId).toBe("dev_cli_060");

    const tab = state.attachedTabs[0]!;
    expect(getRecentActivityKind(tab.activity, now)).toEqual({ kind: "done", at: now - 2_000 });
    expect(getTabVisualState(tab, "connected", undefined, now).badgeText).toBe("DONE");
  });
});
