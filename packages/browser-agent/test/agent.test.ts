/** The agent core driven end to end through a fake platform and a fake backend WebSocket. */
import { deviceKeysFingerprint } from "@bouncer/client/device";
import { BrowserIdentitySchema, WS_CLOSE_UPGRADE_REQUIRED, buildBrowserDeviceKeys } from "@loopin/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStateSnapshot } from "../src/agent-api";
import { startAgent, type Agent } from "../src/core/agent";
import { PAGE_RUNTIME_VERSION } from "../src/page/runtime-api";
import type { TabAccessModel, TabSharingModel } from "../src/platform";
import type { DeviceSession, LocalAttachedTab } from "../src/state/store";
import { AGENT_VERSION } from "../src/version";
import { FakeBrowser, STORE_DISTRIBUTION } from "./fake-browser";
import { FakeWebSocket } from "./fake-websocket";

const TAB = 7;
const TAB_URL = "https://github.com/settings/profile";

const deviceSession = (): DeviceSession => ({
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
  accessToken: "bat_test",
  refreshToken: "brt_test",
  expiresAt: Date.now() + 3_600_000,
  deviceCert: "mock.device.cert",
  deviceId: "dev_browser_1",
  deviceCertExp: Math.floor(Date.now() / 1000) + 86_400,
  fingerprint: "3f9a-1c07-b2e4-90dd-5a61",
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

/** A signed-in browser with one open tab, its agent booted and connected to the backend. */
async function connectedAgent(
  tabAccess: TabAccessModel,
  options: { e2eeOnly?: boolean; tabSharing?: TabSharingModel } = {},
) {
  const browser = new FakeBrowser(tabAccess, PAGE_RUNTIME_VERSION, { tabSharing: options.tabSharing });
  browser.storageData.set("loopin_bouncer_session", deviceSession());
  if (options.e2eeOnly) browser.storageData.set("loopin_e2ee_only", true);
  browser.openTab(TAB, TAB_URL, "GitHub Settings");

  agent = startAgent(browser.platform, { backendUrl: "https://loopin.example.com/" });
  await agent.ready;
  const socket = FakeWebSocket.latest();
  socket.serverOpens();
  socket.serverSends({ type: "connected", connectionId: "c", userSub: "u1", browserPrefix: "k" });
  await vi.waitFor(() => expect(browser.storageData.get("loopin_browser_prefix")).toBe("k"));
  return { browser, socket };
}

async function shareTab(browser: FakeBrowser): Promise<AgentStateSnapshot> {
  const response = await browser.request({
    type: "tab_attach",
    tab: { tabId: TAB, windowId: 1, url: TAB_URL, title: "GitHub Settings" },
  });
  if (!response.ok) throw new Error(response.error);
  return response.data;
}

const storedTab = (browser: FakeBrowser): LocalAttachedTab | undefined =>
  (browser.storageData.get("loopin_attached_tabs") as LocalAttachedTab[] | undefined)?.[0];

describe("agent core", () => {
  it("connects with the stored session and announces this browser's device certificate", async () => {
    const { socket } = await connectedAgent("permanent");
    expect(socket.url).toMatch(/^wss:\/\/loopin\.example\.com\/ws\?access_token=bat_test&browser=/);
    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual({ type: "peer:announce", deviceCert: "mock.device.cert" }),
    );
  });

  it("shares a tab: stores it, tells the server, renders the toolbar and reports the host's access model", async () => {
    const { browser, socket } = await connectedAgent("permanent");
    const state = await shareTab(browser);

    expect(state.tabAccess).toBe("permanent");
    expect(state.browserName).toBe("FakeBrowser");
    expect(state.mcpUrl).toBe("https://loopin.example.com/mcp");
    expect(state.wsStatus).toBe("connected");
    expect(state.attachedTabs).toEqual([
      { tabId: TAB, windowId: 1, url: TAB_URL, title: "GitHub Settings", activeTabGranted: true },
    ]);
    expect(socket.messages()).toContainEqual({
      type: "tab:attached",
      tab: {
        tabId: TAB,
        browserName: "FakeBrowser",
        windowId: 1,
        url: TAB_URL,
        title: "GitHub Settings",
        activeTabGranted: true,
      },
    });
    expect(browser.lastRender(TAB)).toMatchObject({ mode: "idle", badgeText: "ON", pulsePhase: 0 });
  });

  it("runs hosted MCP commands from the backend and answers with the result", async () => {
    const { browser, socket } = await connectedAgent("permanent");
    await shareTab(browser);

    socket.serverSends({
      type: "command:dispatch",
      commandId: "cmd1",
      tabId: TAB,
      command: { type: "browser_snapshot" },
    });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual({
        type: "command:response",
        commandId: "cmd1",
        ok: true,
        result: { type: "snapshot", url: TAB_URL, title: "GitHub Settings", yaml: '- button "Go" [ref=e1]' },
      }),
    );
    expect(storedTab(browser)?.activity).toMatchObject({ lastCommandKind: "query", lastCommandLabel: "Reading page" });
    await vi.waitFor(() => expect(browser.lastRender(TAB)).toMatchObject({ mode: "recent-query" }));
  });

  it("refuses hosted commands in E2EE-only mode and never sends plaintext tab metadata", async () => {
    const { browser, socket } = await connectedAgent("permanent", { e2eeOnly: true });
    await shareTab(browser);
    socket.serverSends({
      type: "command:dispatch",
      commandId: "cmd1",
      tabId: TAB,
      command: { type: "browser_snapshot" },
    });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({ type: "command:error", commandId: "cmd1", error: expect.objectContaining({ code: "E2EE_REQUIRED" }) }),
      ),
    );
    expect(socket.messages().map((m) => m.type)).not.toContain("tab:attached");
    expect(socket.messages()).toContainEqual({ type: "tabs:clear_plaintext" });
    expect(browser.callsTo("snapshot")).toEqual([]);
  });

  it("detaches a tab whose page Stop button was pressed, leaving the already-removed overlay alone", async () => {
    const { browser, socket } = await connectedAgent("permanent");
    await shareTab(browser);

    browser.pressStop(TAB);

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({ type: "tab:detached", tabId: TAB, reason: "user_stopped" }),
      ),
    );
    expect(browser.storageData.has("loopin_attached_tabs")).toBe(false);
    expect(browser.callsTo("destroyOverlay")).toEqual([]);
    await vi.waitFor(() => expect(browser.lastRender(null)).toBeNull());
  });

  it("forgets a shared tab when it closes", async () => {
    const { browser, socket } = await connectedAgent("permanent");
    await shareTab(browser);
    browser.closeTab(TAB);
    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({ type: "tab:detached", tabId: TAB, reason: "tab_closed" }),
      ),
    );
    expect(browser.storageData.has("loopin_attached_tabs")).toBe(false);
  });

  it("follows title and URL changes of a shared tab", async () => {
    const { browser, socket } = await connectedAgent("permanent");
    await shareTab(browser);

    browser.navigateTab(TAB, "https://github.com/settings/keys", "SSH keys");

    await vi.waitFor(() =>
      expect(storedTab(browser)).toMatchObject({ url: "https://github.com/settings/keys", title: "SSH keys" }),
    );
    expect(socket.messages().filter((m) => m.type === "tab:attached").at(-1)).toMatchObject({
      tab: { url: "https://github.com/settings/keys", title: "SSH keys" },
    });
  });

  it("reports its agent release to the backend for the minimum-version ratchet", async () => {
    const { socket } = await connectedAgent("permanent");
    expect(new URL(socket.url).searchParams.get("v")).toBe(AGENT_VERSION);
  });

  it("runs browser_done: shows the agent's summary on the page and reads as finished", async () => {
    const { browser, socket } = await connectedAgent("permanent");
    await shareTab(browser);

    socket.serverSends({
      type: "command:dispatch",
      commandId: "cmd1",
      tabId: TAB,
      command: { type: "browser_done", message: "Token created" },
    });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual({ type: "command:response", commandId: "cmd1", ok: true, result: { type: "done" } }),
    );
    expect(browser.callsTo("done").map((c) => c.args)).toEqual([["Token created"]]);
    expect(storedTab(browser)?.activity).toMatchObject({ lastCommandKind: "done", lastCommandLabel: "Token created" });
    await vi.waitFor(() => expect(browser.lastRender(TAB)).toMatchObject({ mode: "done", badgeText: "DONE" }));
  });

  it("answers a command this release does not know with an immediate error instead of a timeout", async () => {
    const { socket } = await connectedAgent("permanent");
    socket.serverSends({
      type: "command:dispatch",
      commandId: "cmd_future",
      tabId: TAB,
      command: { type: "browser_future_command_v9" },
    });
    expect(socket.messages()).toContainEqual({
      type: "command:error",
      commandId: "cmd_future",
      ok: false,
      error: {
        code: "INVALID_COMMAND",
        message: `This loopin Fake extension (v${AGENT_VERSION}) does not support this command. Please update the extension.`,
      },
    });
  });

  it("stops reconnecting once the backend requires an update, until the user signs out", async () => {
    const { browser, socket } = await connectedAgent("permanent");
    socket.serverSends({
      type: "upgrade_required",
      minVersion: "9.0.0",
      currentVersion: AGENT_VERSION,
      message: "Update loopin to v9.0.0 or newer.",
    });
    socket.serverCloses(WS_CLOSE_UPGRADE_REQUIRED, "Update loopin extension to v9.0.0+");

    const required = await browser.request({ type: "get_state" });
    expect(required).toMatchObject({
      ok: true,
      data: {
        wsStatus: "disconnected",
        lastError: null,
        upgradeRequired: {
          minVersion: "9.0.0",
          message: "Update loopin to v9.0.0 or newer.",
          upgradeUrl: STORE_DISTRIBUTION.updateUrl,
        },
      },
    });
    // get_state reconnects a signed-in agent, but not one the backend refuses.
    expect(FakeWebSocket.instances).toEqual([socket]);

    const signedOut = await browser.request({ type: "auth_logout" });
    expect(signedOut).toMatchObject({ ok: true, data: { upgradeRequired: null } });
  });

  it("words its own update prompt on hosts the backend's prompt does not describe", async () => {
    const browser = new FakeBrowser("permanent", PAGE_RUNTIME_VERSION, {
      distribution: {
        productName: "Mac app",
        shortProductName: "app",
        updateUrl: null,
        usesBackendUpgradePrompt: false,
      },
    });
    browser.storageData.set("loopin_bouncer_session", deviceSession());
    agent = startAgent(browser.platform);
    await agent.ready;
    const socket = FakeWebSocket.latest();
    socket.serverOpens();
    socket.serverCloses(WS_CLOSE_UPGRADE_REQUIRED, "Update loopin extension to v9.0.0+");

    expect(await browser.request({ type: "get_state" })).toMatchObject({
      ok: true,
      data: {
        upgradeRequired: {
          message: `Your loopin Mac app (v${AGENT_VERSION}) is out of date. Please update it to continue.`,
          upgradeUrl: null,
        },
      },
    });
  });

  it("opens Bouncer's verification page through the platform when sign-in starts", async () => {
    const browser = new FakeBrowser("permanent", PAGE_RUNTIME_VERSION);
    // Bouncer echoes the fingerprint of the device keys it will certify.
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) =>
      Response.json({
        device_fingerprint: await deviceKeysFingerprint(
          buildBrowserDeviceKeys(BrowserIdentitySchema.parse(browser.storageData.get("loopin_e2ee_identity"))),
        ),
        device_code: "dc_1",
        user_code: "ABCD-EFGH",
        verification_uri: "https://bouncer.example.com/device",
        verification_uri_complete: "https://bouncer.example.com/device?code=ABCD-EFGH",
        expires_in: 600,
        interval: 5,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    agent = startAgent(browser.platform, { bouncerIssuer: "https://bouncer.example.com" });
    await agent.ready;
    const response = await browser.request({ type: "auth_start_device" });

    expect(response).toMatchObject({ ok: true, data: { pendingDeviceLogin: { userCode: "ABCD-EFGH" } } });
    expect(browser.createdTabs).toEqual(["https://bouncer.example.com/device?code=ABCD-EFGH"]);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://bouncer.example.com/oauth/device_authorization");
  });
});

describe("shared tabs across browser sessions", () => {
  /** Boots an agent on `browser` (its storage as a previous run left it) and returns its state. */
  async function boot(browser: FakeBrowser): Promise<AgentStateSnapshot> {
    agent = startAgent(browser.platform);
    await agent.ready;
    const response = await browser.request({ type: "get_state" });
    if (!response.ok) throw new Error(response.error);
    return response.data;
  }

  it("keeps shared tabs while the browser session lasts (e.g. the agent restarted)", async () => {
    const { browser } = await connectedAgent("permanent");
    await shareTab(browser);
    agent?.stop();

    const state = await boot(browser);
    expect(state.attachedTabs.map((t) => t.tabId)).toEqual([TAB]);
  });

  it("forgets shared tabs recorded in an earlier browser session, whose tab IDs were reissued", async () => {
    const { browser } = await connectedAgent("permanent");
    await shareTab(browser);
    agent?.stop();

    // The browser restarted: tab IDs start over, and tab 7 is now some unrelated page.
    browser.sessionId = "session-2";
    browser.openTab(TAB, "https://unrelated.example.com/", "Unrelated");
    const rendersBefore = browser.toolbarRenders.length;

    const state = await boot(browser);
    expect(state.attachedTabs).toEqual([]);
    expect(browser.storageData.has("loopin_attached_tabs")).toBe(false);
    // The unrelated tab now holding that ID is never marked as shared.
    expect(browser.toolbarRenders.slice(rendersBefore).filter((r) => r.tabId === TAB)).toEqual([]);
    // On reconnect, reports extension_reloaded so agents know why the prior shared tab went away.
    const nextSocket = FakeWebSocket.latest();
    nextSocket.serverOpens();
    await vi.waitFor(() =>
      expect(nextSocket.messages()).toContainEqual(
        expect.objectContaining({
          type: "tab:detached",
          tabId: TAB,
          reason: "extension_reloaded",
          url: TAB_URL,
          title: "GitHub Settings",
        }),
      ),
    );
  });

  it("migrates a shared tab when Chrome replaces its tab ID (e.g. Memory Saver discard)", async () => {
    const { browser, socket } = await connectedAgent("activeTab");
    await shareTab(browser);

    browser.replaceTab(TAB, 99, { granted: false });

    await vi.waitFor(() =>
      expect(storedTab(browser)).toMatchObject({
        tabId: 99,
        url: TAB_URL,
        activeTabGranted: false,
      }),
    );
    expect(socket.messages()).toContainEqual(
      expect.objectContaining({ type: "tab:detached", tabId: TAB, reason: "tab_replaced" }),
    );
    expect(socket.messages()).toContainEqual(
      expect.objectContaining({
        type: "tab:attached",
        tab: expect.objectContaining({ tabId: 99, activeTabGranted: false }),
      }),
    );
  });

  it("clears blocked iframe origins when the user grants matching host permissions", async () => {
    const { browser } = await connectedAgent("activeTab");
    await shareTab(browser);
    const stored = browser.storageData.get("loopin_attached_tabs") as Array<Record<string, unknown>>;
    stored[0]!.blockedIframeOrigins = ["https://support.cloud.google.com", "https://other.example.com"];

    browser.emitHostPermissionsAdded(["https://support.cloud.google.com/*"]);

    await vi.waitFor(async () => {
      expect(await browser.request({ type: "get_state" })).toMatchObject({
        ok: true,
        data: {
          attachedTabs: [
            expect.objectContaining({
              tabId: TAB,
              blockedIframeOrigins: ["https://other.example.com"],
            }),
          ],
        },
      });
    });
  });

  it("forgets shared tabs that closed while the agent was not running", async () => {
    const { browser } = await connectedAgent("permanent");
    await shareTab(browser);
    agent?.stop();
    browser.tabsById.delete(TAB);

    const state = await boot(browser);
    expect(state.attachedTabs).toEqual([]);
  });
});

describe("tab access model", () => {
  it("activeTab host: a cross-origin navigation revokes access and pauses the tab", async () => {
    const { browser, socket } = await connectedAgent("activeTab");
    await shareTab(browser);

    socket.serverSends({
      type: "command:dispatch",
      commandId: "nav",
      tabId: TAB,
      command: { type: "browser_navigate", url: "https://example.com/elsewhere" },
    });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({
          type: "command:response",
          commandId: "nav",
          result: expect.objectContaining({ type: "navigated", activeTabGrantRevoked: true }),
        }),
      ),
    );
    expect(storedTab(browser)).toMatchObject({ activeTabGranted: false });
    await vi.waitFor(() => expect(browser.lastRender(TAB)).toMatchObject({ mode: "paused", badgeText: "!" }));
    // The completed load arrived without a URL, which Chrome-like hosts use to signal revocation.
    expect(socket.messages()).toContainEqual({
      type: "tab:grant_revoked",
      tabId: TAB,
      reason: "cross_origin_navigation",
    });
  });

  it("activeTab host: re-sharing the tab restores access", async () => {
    const { browser } = await connectedAgent("activeTab");
    await shareTab(browser);
    browser.emitRawUpdate(TAB, { status: "complete" }, { tabId: TAB, windowId: 1, status: "complete", active: true });
    await vi.waitFor(() => expect(storedTab(browser)).toMatchObject({ activeTabGranted: false }));

    const state = await shareTab(browser);
    expect(state.attachedTabs[0]).toMatchObject({ activeTabGranted: true });
  });

  it("permanent host: a cross-origin navigation returns a fresh snapshot and access stays", async () => {
    const { browser, socket } = await connectedAgent("permanent");
    await shareTab(browser);

    socket.serverSends({
      type: "command:dispatch",
      commandId: "nav",
      tabId: TAB,
      command: { type: "browser_navigate", url: "https://example.com/elsewhere" },
    });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({
          type: "command:response",
          commandId: "nav",
          result: expect.objectContaining({ type: "snapshot", url: "https://example.com/elsewhere" }),
        }),
      ),
    );
    expect(storedTab(browser)).toMatchObject({ url: "https://example.com/elsewhere", activeTabGranted: true });
    expect(socket.messages().map((m) => m.type)).not.toContain("tab:grant_revoked");
  });

  it("permanent host: a completed load without a URL never revokes access", async () => {
    const { browser, socket } = await connectedAgent("permanent");
    await shareTab(browser);

    browser.emitRawUpdate(TAB, { status: "complete" }, { tabId: TAB, windowId: 1, status: "complete", active: true });
    const state = await browser.request({ type: "get_state" });

    expect(state).toMatchObject({ ok: true, data: { attachedTabs: [{ activeTabGranted: true }] } });
    expect(socket.messages().map((m) => m.type)).not.toContain("tab:grant_revoked");
  });
});

describe("every-tab sharing (the Mac app)", () => {
  const OTHER = 8;
  const OTHER_URL = "https://example.com/";

  const everyTabAgent = (options: { e2eeOnly?: boolean } = {}) =>
    connectedAgent("permanent", { ...options, tabSharing: "everyTab" });

  const attachedIds = (browser: FakeBrowser): number[] =>
    ((browser.storageData.get("loopin_attached_tabs") as LocalAttachedTab[] | undefined) ?? []).map((t) => t.tabId);

  const announcedIds = (socket: FakeWebSocket): number[] =>
    socket.messages().flatMap((m) => (m.type === "tab:attached" ? [(m.tab as { tabId: number }).tabId] : []));

  it("shares every open tab once connected, and says so in its state", async () => {
    const { browser, socket } = await everyTabAgent();

    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB]));
    await vi.waitFor(() => expect(announcedIds(socket)).toEqual([TAB]));
    const state = await browser.request({ type: "get_state" });
    expect(state).toMatchObject({
      ok: true,
      data: { tabSharing: "everyTab", attachedTabs: [{ tabId: TAB, url: TAB_URL, activeTabGranted: true }] },
    });
  });

  it("shares a tab as it opens, once, however many events it reports", async () => {
    const { browser, socket } = await everyTabAgent();
    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB]));

    browser.createTab(OTHER, OTHER_URL, "Example Domain");

    await vi.waitFor(() =>
      expect(browser.storageData.get("loopin_attached_tabs")).toContainEqual(
        expect.objectContaining({ tabId: OTHER, url: OTHER_URL, title: "Example Domain" }),
      ),
    );
    expect(attachedIds(browser)).toEqual([TAB, OTHER]);
    expect(announcedIds(socket).filter((id) => id === OTHER).length).toBeGreaterThanOrEqual(1);
  });

  it("runs commands in a tab nobody switched on", async () => {
    const { browser, socket } = await everyTabAgent();
    browser.createTab(OTHER, OTHER_URL, "Example Domain");
    await vi.waitFor(() => expect(attachedIds(browser)).toContain(OTHER));

    socket.serverSends({ type: "command:dispatch", commandId: "c1", tabId: OTHER, command: { type: "browser_snapshot" } });

    await vi.waitFor(() =>
      expect(socket.messages()).toContainEqual(
        expect.objectContaining({ type: "command:response", commandId: "c1", ok: true }),
      ),
    );
  });

  it("forgets a tab when it closes", async () => {
    const { browser, socket } = await everyTabAgent();
    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB]));

    browser.closeTab(TAB);

    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([]));
    expect(socket.messages()).toContainEqual(
      expect.objectContaining({ type: "tab:detached", tabId: TAB, reason: "tab_closed" }),
    );
  });

  it("offers nothing to stop: refuses detach requests and has no Stop button to listen to", async () => {
    const { browser } = await everyTabAgent();
    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB]));

    expect(browser.platform.channel.onStopRequested).toBeUndefined();
    expect(await browser.request({ type: "tab_detach", tabId: TAB })).toEqual({
      ok: false,
      error: "Every tab in FakeBrowser is shared; there is nothing to stop.",
    });
    expect(await browser.request({ type: "tab_detach_all" })).toMatchObject({ ok: false });
    expect(attachedIds(browser)).toEqual([TAB]);
  });

  it("shares nothing while signed out, and stops sharing when the user signs out", async () => {
    const { browser } = await everyTabAgent();
    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB]));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));

    expect(await browser.request({ type: "auth_logout" })).toMatchObject({ ok: true, data: { attachedTabs: [] } });
    browser.createTab(OTHER, OTHER_URL);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const state = await browser.request({ type: "get_state" });
    expect(state).toMatchObject({ ok: true, data: { session: null, attachedTabs: [] } });
  });

  it("keeps tab metadata off the server in E2EE-only mode", async () => {
    const { browser, socket } = await everyTabAgent({ e2eeOnly: true });
    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB]));
    browser.createTab(OTHER, OTHER_URL);
    await vi.waitFor(() => expect(attachedIds(browser)).toEqual([TAB, OTHER]));

    expect(announcedIds(socket)).toEqual([]);
  });
});
