/** End-to-end tests for Browsish Bouncer device login and E2EE session handoff. */
import {
  HANDOFF_CRYPTO_SUITE,
  HANDOFF_PROTOCOL_VERSION,
  generateHandoffKeyPair,
  openSessionHandoffEnvelope,
  type HandoffEnvelope,
  type SessionHandoffPayload,
} from "@loopin/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startAgent, type Agent } from "../src/core/agent";
import { PAGE_RUNTIME_VERSION } from "../src/page/runtime-api";
import type { DeviceSession } from "../src/state/store";
import { FakeBrowser } from "./fake-browser";
import { FakeWebSocket } from "./fake-websocket";

const BROWSISH_URL = "https://browsish.example.com";

const makeDeviceSession = (accessToken = "bat_browsish_1"): DeviceSession => ({
  kind: "device",
  user: {
    sub: "u1",
    role: "member",
    roles: ["member"],
    permissions: [],
    appRole: "member",
    isAdmin: false,
    waitlisted: false,
  },
  accessToken,
  refreshToken: "brt_browsish_1",
  expiresAt: Date.now() + 3_600_000,
  deviceCert: "mock.browsish.cert",
  deviceId: "dev_browsish_1",
  deviceCertExp: Math.floor(Date.now() / 1000) + 86_400,
  fingerprint: "3f9a-1c07-b2e4-90dd-5a61",
});

const samplePayload = (): SessionHandoffPayload => ({
  v: HANDOFF_PROTOCOL_VERSION,
  ts: Date.now(),
  url: "https://app.example.com/inbox",
  origin: "https://app.example.com",
  title: "Inbox",
  cookies: [
    {
      name: "session",
      value: "s3cr3t",
      domain: ".example.com",
      hostOnly: false,
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
      session: true,
    },
  ],
  localStorage: [["theme", "dark"]],
  sessionStorage: [["draft", "hello"]],
  indexedDb: [
    {
      name: "authDb",
      version: 1,
      stores: [
        {
          name: "tokens",
          keyPath: "id",
          autoIncrement: false,
          indexes: [],
          records: [{ key: "primary", value: { id: "primary", tok: "abc" } }],
        },
      ],
    },
  ],
});

let agent: Agent | null = null;

beforeEach(() => {
  FakeWebSocket.instances.length = 0;
  vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
  agent?.stop();
  agent = null;
  vi.unstubAllGlobals();
});

describe("Browsish E2EE session handoff", () => {
  it("fetches pubkey, encrypts session client-side, posts opaque envelope, and opens openUrl", async () => {
    const serverKey = await generateHandoffKeyPair();
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_loopin"));
    browser.storageData.set("loopin_browsish_session", makeDeviceSession("bat_browsish"));

    let receivedEnvelope: HandoffEnvelope | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("Authorization");
      if (url === `${BROWSISH_URL}/api/handoff/pubkey`) {
        expect(auth).toBe("Bearer bat_browsish");
        return Response.json({
          v: HANDOFF_PROTOCOL_VERSION,
          suite: HANDOFF_CRYPTO_SUITE,
          keyId: serverKey.keyId,
          publicKey: serverKey.publicKey,
        });
      }
      if (url === `${BROWSISH_URL}/api/handoff/session`) {
        expect(auth).toBe("Bearer bat_browsish");
        const body = JSON.parse(String(init?.body)) as { envelope: HandoffEnvelope; context: string };
        expect(body.context).toBe("default");
        // Verify no plaintext secrets leaked outside the ciphertext
        expect(String(init?.body)).not.toContain("s3cr3t");
        expect(String(init?.body)).not.toContain("app.example.com");
        receivedEnvelope = body.envelope;
        return Response.json({
          ok: true,
          tabId: 42,
          url: "https://app.example.com/inbox",
          openUrl: `${BROWSISH_URL}/i/tok_123/`,
          seeded: { cookies: 1, localStorage: 1, sessionStorage: 1, indexedDbDatabases: 1 },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    agent = startAgent(browser.platform, {
      backendUrl: "https://loopin.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    const payload = samplePayload();
    const res = await browser.request({ type: "browsish_handoff", payload });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.data.lastBrowsishHandoff).toMatchObject({
      url: payload.url,
      openUrl: `${BROWSISH_URL}/i/tok_123/`,
      seeded: { cookies: 1, localStorage: 1, sessionStorage: 1, indexedDbDatabases: 1 },
    });
    expect(browser.createdTabs).toContain(`${BROWSISH_URL}/i/tok_123/`);

    // Verify container can decrypt the exact envelope sent by the agent
    expect(receivedEnvelope).not.toBeNull();
    const decrypted = await openSessionHandoffEnvelope({
      envelope: receivedEnvelope!,
      serverKeyId: serverKey.keyId,
      serverPublicKeyBytes: serverKey.publicKeyBytes,
      serverPrivateKey: serverKey.privateKey,
    });
    expect(decrypted).toEqual(payload);
  });

  it("retries once automatically when container returns 409 KEY_MISMATCH", async () => {
    const oldKey = await generateHandoffKeyPair();
    const newKey = await generateHandoffKeyPair();
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_loopin"));
    browser.storageData.set("loopin_browsish_session", makeDeviceSession("bat_browsish"));

    let pubkeyCalls = 0;
    let sessionCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${BROWSISH_URL}/api/handoff/pubkey`) {
        pubkeyCalls += 1;
        const k = pubkeyCalls === 1 ? oldKey : newKey;
        return Response.json({
          v: HANDOFF_PROTOCOL_VERSION,
          suite: HANDOFF_CRYPTO_SUITE,
          keyId: k.keyId,
          publicKey: k.publicKey,
        });
      }
      if (url === `${BROWSISH_URL}/api/handoff/session`) {
        sessionCalls += 1;
        const body = JSON.parse(String(init?.body)) as { envelope: HandoffEnvelope };
        if (body.envelope.keyId !== newKey.keyId) {
          return Response.json({ error: "Key rotated", code: "KEY_MISMATCH" }, { status: 409 });
        }
        const decrypted = await openSessionHandoffEnvelope({
          envelope: body.envelope,
          serverKeyId: newKey.keyId,
          serverPublicKeyBytes: newKey.publicKeyBytes,
          serverPrivateKey: newKey.privateKey,
        });
        expect(decrypted.url).toBe("https://app.example.com/inbox");
        return Response.json({
          ok: true,
          tabId: 7,
          url: decrypted.url,
          openUrl: `${BROWSISH_URL}/i/tok_retry/`,
          seeded: { cookies: 1, localStorage: 1, sessionStorage: 1, indexedDbDatabases: 1 },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    agent = startAgent(browser.platform, {
      backendUrl: "https://loopin.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    const res = await browser.request({ type: "browsish_handoff", payload: samplePayload() });
    expect(res.ok).toBe(true);
    expect(pubkeyCalls).toBe(2);
    expect(sessionCalls).toBe(2);
    expect(browser.createdTabs).toContain(`${BROWSISH_URL}/i/tok_retry/`);
  });

  it("fails cleanly when not signed into Browsish", async () => {
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_loopin"));

    agent = startAgent(browser.platform, {
      backendUrl: "https://loopin.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    const res = await browser.request({ type: "browsish_handoff", payload: samplePayload() });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toMatch(/Sign in to Browsish/i);
    }
  });

  it("completes background handoff on permission grant and deduplicates by handoffId", async () => {
    const serverKey = await generateHandoffKeyPair();
    const browser = new FakeBrowser("activeTab", PAGE_RUNTIME_VERSION);
    browser.storageData.set("loopin_bouncer_session", makeDeviceSession("bat_loopin"));
    browser.storageData.set("loopin_browsish_session", makeDeviceSession("bat_browsish"));

    let onHandoffReady: ((tab: { tabId: number; url?: string }, handoffId: string) => void) | null = null;
    const captureTabSession = vi.fn(async () => samplePayload());
    const platform = {
      ...browser.platform,
      captureTabSession,
      channel: {
        ...browser.platform.channel,
        onBrowsishHandoffReady(listener: (tab: { tabId: number; url?: string }, handoffId: string) => void) {
          onHandoffReady = listener;
          return () => {
            onHandoffReady = null;
          };
        },
      },
    };

    let postCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === `${BROWSISH_URL}/api/handoff/pubkey`) {
          return Response.json({
            v: HANDOFF_PROTOCOL_VERSION,
            suite: HANDOFF_CRYPTO_SUITE,
            keyId: serverKey.keyId,
            publicKey: serverKey.publicKey,
          });
        }
        if (url === `${BROWSISH_URL}/api/handoff/session`) {
          postCount += 1;
          return Response.json({
            ok: true,
            tabId: 9,
            url: "https://app.example.com/inbox",
            openUrl: `${BROWSISH_URL}/i/tok_bg/`,
            seeded: { cookies: 1, localStorage: 1, sessionStorage: 1, indexedDbDatabases: 1 },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    agent = startAgent(platform, {
      backendUrl: "https://loopin.example.com",
      browsishUrl: BROWSISH_URL,
    });
    await agent.ready;

    const tab = { tabId: 11, windowId: 1, url: "https://app.example.com/inbox", title: "Inbox" };
    // Simulate both macOS `permissions.onAdded` AND a fallback popup request for the same handoffId
    onHandoffReady!(tab, "hid-123");
    const res = await browser.request({ type: "browsish_handoff_tab", tab, handoffId: "hid-123" });
    expect(res.ok).toBe(true);
    expect(captureTabSession).toHaveBeenCalledTimes(1);
    expect(postCount).toBe(1);
    expect(browser.createdTabs).toEqual([`${BROWSISH_URL}/i/tok_bg/`]);
  });
});
