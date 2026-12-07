/**
 * The extension's popup page as built: the shared popup mounted on Chrome's APIs (stubbed), so
 * the Chrome host wiring — messaging, tab queries, focusing tabs, state events — is exercised.
 * The popup UI itself is covered in @loopin/browser-agent.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { AgentStateSnapshot } from "@loopin/browser-agent";
import { chromium, type Browser, type Page } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ORIGIN = "http://popup.test";

const STATE: AgentStateSnapshot = {
  backendUrl: "https://loopin.example.com",
  bouncerIssuer: "https://bouncer.example.com",
  mcpUrl: "https://loopin.example.com/mcp",
  browserName: "Chrome",
  tabAccess: "activeTab",
  tabSharing: "chosen",
  session: { token: "legacy", refreshAt: Math.floor(Date.now() / 1000) + 3600 } as AgentStateSnapshot["session"],
  pendingDeviceLogin: null,
  attachedTabs: [
    { tabId: 12, windowId: 2, url: "https://dashboard.stripe.com/", title: "Stripe", activeTabGranted: true },
  ],
  browserPrefix: "k",
  e2eeOnly: false,
  pairedClients: [],
  knownCertifiedDevices: [],
  deviceCertified: false,
  browserFingerprint: null,
  activePairing: null,
  wsStatus: "connected",
  lastError: null,
  upgradeRequired: null,
};

/** Installed before the popup runs; records Chrome and window API calls in `window.__calls`. */
function installChromeStub(state: AgentStateSnapshot): void {
  const w = window as unknown as { __calls: unknown[]; __stateListeners: Array<() => void>; chrome: unknown };
  w.__calls = [];
  w.__stateListeners = [];
  window.close = () => void w.__calls.push(["window.close"]);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (text: string) => void w.__calls.push(["clipboard.writeText", text]) },
  });
  w.chrome = {
    runtime: {
      sendMessage: async (request: unknown) => {
        w.__calls.push(["sendMessage", request]);
        return { ok: true, data: state };
      },
    },
    tabs: {
      query: async () => [
        { id: 11, windowId: 1, url: "https://app.acme.dev/", title: "Acme", active: true, status: "complete" },
      ],
      update: async (tabId: number, props: unknown) => void w.__calls.push(["tabs.update", tabId, props]),
    },
    windows: {
      update: async (windowId: number, props: unknown) => void w.__calls.push(["windows.update", windowId, props]),
    },
    storage: {
      local: { onChanged: { addListener: (listener: () => void) => void w.__stateListeners.push(listener) } },
    },
  };
}

let outDir: string;
let browser: Browser;

beforeAll(async () => {
  const root = resolve(import.meta.dirname, "..");
  outDir = mkdtempSync(join(tmpdir(), "loopin-ext-popup-"));
  await build({
    root,
    configFile: join(root, "vite.config.ts"),
    logLevel: "silent",
    build: { outDir, emptyOutDir: true, sourcemap: false },
  });
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  rmSync(outDir, { recursive: true, force: true });
});

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
};

async function openPopup(state: AgentStateSnapshot = STATE): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 320, height: 200 } });
  await page.route(`${ORIGIN}/**`, (route) => {
    const file = join(outDir, new URL(route.request().url()).pathname);
    return route.fulfill({
      body: readFileSync(file),
      contentType: CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
    });
  });
  await page.addInitScript(installChromeStub, state);
  await page.goto(`${ORIGIN}/popup.html`);
  await page.locator("#view-signed-in:not(.hidden)").waitFor();
  return page;
}

const calls = (page: Page) => page.evaluate(() => (window as unknown as { __calls: unknown[] }).__calls);

describe("extension popup on Chrome APIs", () => {
  it("renders the current tab from chrome.tabs and the brand icon from the extension's icons", async () => {
    const page = await openPopup();
    expect(await page.locator("#current-title").textContent()).toBe("Acme");
    expect(await page.locator("#brand-icon").getAttribute("src")).toBe("icons/icon-48.png");
    expect(await page.locator("#brand-icon").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(48);
    expect(await calls(page)).toContainEqual(["sendMessage", { type: "get_state" }]);
    await page.close();
  });

  it("sends agent requests through chrome.runtime and focuses tabs through chrome.tabs/windows", async () => {
    const page = await openPopup();

    await page.locator("#current-switch").click();
    await expect.poll(() => calls(page)).toContainEqual([
      "sendMessage",
      {
        type: "tab_attach",
        tab: { tabId: 11, windowId: 1, url: "https://app.acme.dev/", title: "Acme", favIconUrl: undefined },
      },
    ]);

    await page.locator("#others-summary").click();
    await page.locator("#others-list .row-text").click();
    await expect.poll(() => calls(page)).toContainEqual(["windows.update", 2, { focused: true }]);
    expect(await calls(page)).toContainEqual(["tabs.update", 12, { active: true }]);
    await page.close();
  });

  it("copies the share link to the clipboard and closes the popup window", async () => {
    const page = await openPopup({
      ...STATE,
      attachedTabs: [
        { tabId: 11, windowId: 1, url: "https://app.acme.dev/", title: "Acme", activeTabGranted: true },
        ...STATE.attachedTabs,
      ],
    });
    await page.locator("#copy-btn").click();
    await expect.poll(() => calls(page)).toContainEqual(["window.close"]);
    // BROWSER_PREFIX "k" + base32(tab 11) = "kb".
    expect(await calls(page)).toContainEqual(["clipboard.writeText", "User has shared tab https://loopin.example.com/tab/kb"]);
    await page.close();
  });

  it("re-renders when chrome.storage reports a change", async () => {
    const page = await openPopup();
    const before = (await calls(page)).length;
    await page.evaluate(() =>
      (window as unknown as { __stateListeners: Array<() => void> }).__stateListeners.forEach((l) => l()),
    );
    await expect.poll(async () => (await calls(page)).length).toBeGreaterThan(before);
    await page.close();
  });
});
