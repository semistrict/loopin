import { describe, expect, it } from "vitest";
import { PAGE_RUNTIME_VERSION } from "../src/page/runtime-api";
import type { TabAccessModel } from "../src/platform";
import { createPageRuntimeClient } from "../src/tabs/page-runtime-client";
import { createTabCommandExecutor, type TabActionOutcome } from "../src/tabs/tab-actions";
import { FakeBrowser } from "./fake-browser";

const TAB = 42;

function setup(tabAccess: TabAccessModel, url = "https://github.com/settings/profile") {
  const browser = new FakeBrowser(tabAccess, PAGE_RUNTIME_VERSION);
  const tab = browser.openTab(TAB, url, "GitHub Settings");
  const executor = createTabCommandExecutor(browser.platform, createPageRuntimeClient(browser.platform));
  return { browser, tab, executor };
}

function expectSnapshotOf(outcome: TabActionOutcome, url: string): void {
  expect(outcome).toMatchObject({ ok: true, result: { type: "snapshot", url } });
}

function expectGrantRevoked(outcome: TabActionOutcome): void {
  expect(outcome).toMatchObject({ ok: true, result: { type: "navigated", activeTabGrantRevoked: true } });
  if (outcome.ok && outcome.result.type === "navigated") {
    expect(outcome.result.note).toContain("different origin");
  }
}

describe("tab commands on an activeTab host", () => {
  it("keeps access and returns a fresh snapshot on same-origin browser_navigate", async () => {
    const { executor } = setup("activeTab");
    const outcome = await executor.execute(TAB, {
      type: "browser_navigate",
      url: "https://github.com/settings/personal-access-tokens/new",
    });
    expectSnapshotOf(outcome, "https://github.com/settings/personal-access-tokens/new");
  });

  it("reports activeTabGrantRevoked when browser_navigate crosses origins", async () => {
    const { executor } = setup("activeTab");
    const outcome = await executor.execute(TAB, { type: "browser_navigate", url: "https://example.com/other" });
    expectGrantRevoked(outcome);
    if (outcome.ok && outcome.result.type === "navigated") {
      expect(outcome.result.url).toBe("https://example.com/other");
    }
  });

  it("waits for a same-origin load after a click and returns the new page snapshot", async () => {
    const { browser, executor } = setup("activeTab", "https://github.com/settings/personal-access-tokens/new");
    browser.runtime.click = (tab) => {
      browser.navigateTab(tab.tabId, "https://github.com/settings/personal-access-tokens/123");
      return { ok: true };
    };
    const outcome = await executor.execute(TAB, { type: "browser_click", element: "Generate token", ref: "e1" });
    expectSnapshotOf(outcome, "https://github.com/settings/personal-access-tokens/123");
    // The new document got a fresh runtime that re-shows the click in its top pill.
    expect(browser.callsTo("syncRecent").at(-1)?.args.slice(0, 1)).toEqual(["mutation"]);
  });

  it("reports revocation when a click triggers a cross-origin navigation", async () => {
    const { browser, executor } = setup("activeTab");
    browser.runtime.click = (tab) => {
      browser.navigateTab(tab.tabId, "https://external.example.com/done");
      return { ok: true };
    };
    const outcome = await executor.execute(TAB, { type: "browser_click", element: "External link", ref: "e1" });
    expectGrantRevoked(outcome);
  });
});

describe("tab commands on a host with permanent tab access", () => {
  it("returns a fresh snapshot when browser_navigate crosses origins", async () => {
    const { executor } = setup("permanent");
    const outcome = await executor.execute(TAB, { type: "browser_navigate", url: "https://example.com/other" });
    expectSnapshotOf(outcome, "https://example.com/other");
  });

  it("returns the new page snapshot when a click crosses origins", async () => {
    const { browser, executor } = setup("permanent");
    browser.runtime.click = (tab) => {
      browser.navigateTab(tab.tabId, "https://external.example.com/done");
      return { ok: true };
    };
    const outcome = await executor.execute(TAB, { type: "browser_click", element: "External link", ref: "e1" });
    expectSnapshotOf(outcome, "https://external.example.com/done");
  });

  it("never reports a revoked grant, even if the host refuses scripting", async () => {
    const { tab, executor } = setup("permanent");
    tab.granted = false;
    const outcome = await executor.execute(TAB, { type: "browser_navigate", url: "https://example.com/other" });
    expect(outcome).toMatchObject({ ok: false, error: { code: "ACTIVE_TAB_REQUIRED" } });
  });
});

describe("page runtime sequencing", () => {
  it("injects the runtime once, then reuses the current runtime", async () => {
    const { browser, executor } = setup("permanent");
    await executor.execute(TAB, { type: "browser_snapshot" });
    await executor.execute(TAB, { type: "browser_snapshot" });
    expect(browser.injections).toEqual([TAB]);
    expect(browser.callsTo("snapshot").map((c) => c.args)).toEqual([
      [false, null, true],
      [false, null, true],
    ]);
  });

  it("replaces a runtime left by an older loopin version", async () => {
    const { browser, tab, executor } = setup("permanent");
    tab.runtimeVersion = PAGE_RUNTIME_VERSION - 1;
    await executor.execute(TAB, { type: "browser_snapshot" });
    expect(browser.injections).toEqual([TAB]);
    expect(tab.runtimeVersion).toBe(PAGE_RUNTIME_VERSION);
  });

  it("temporarily hides the overlay during screenshot capture and flashes the indicator afterward", async () => {
    const { browser, tab, executor } = setup("activeTab");
    tab.runtimeVersion = PAGE_RUNTIME_VERSION;

    const outcome = await executor.execute(TAB, { type: "browser_take_screenshot" });

    expect(outcome).toEqual({ ok: true, result: { type: "screenshot", mimeType: "image/jpeg", base64: "AQID" } });
    expect(browser.screenshots).toEqual([{ tabId: TAB, format: "jpeg", quality: 50 }]);
    expect(browser.callsTo("setOverlayHidden").map((c) => c.args)).toEqual([[true], [false]]);
    expect(browser.callsTo("indicate").map((c) => c.args)).toEqual([["query", "Taking screenshot"]]);
  });

  it("does not inject a runtime just to hide an overlay that is not there", async () => {
    const { browser, executor } = setup("activeTab");
    await executor.execute(TAB, { type: "browser_take_screenshot", raw: true });
    expect(browser.screenshots).toEqual([{ tabId: TAB, format: "png", quality: undefined }]);
    expect(browser.callsTo("setOverlayHidden")).toEqual([]);
    // Only the post-capture indicator flash needs the runtime.
    expect(browser.injections).toEqual([TAB]);
  });

  it("reports a closed tab as TAB_NOT_FOUND", async () => {
    const { browser, executor } = setup("permanent");
    browser.closeTab(TAB);
    const outcome = await executor.execute(TAB, { type: "browser_hover", element: "Go", ref: "e1" });
    expect(outcome).toMatchObject({ ok: false, error: { code: "TAB_NOT_FOUND" } });
  });
});
