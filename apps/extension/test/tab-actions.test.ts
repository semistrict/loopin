import { afterEach, describe, expect, it, vi } from "vitest";
import { executeTabCommand } from "../src/tab-actions";

type UpdatedListener = (
  tabId: number,
  changeInfo: chrome.tabs.TabChangeInfo,
  tab: chrome.tabs.Tab,
) => void;
type RemovedListener = (tabId: number) => void;

function installChromeMock(options: {
  initialUrl?: string;
  crossOriginOnNavigate?: boolean;
  triggerLoadOnClick?: "none" | "same-origin" | "cross-origin";
}) {
  let tabUrl = options.initialUrl ?? "https://github.com/settings/profile";
  let tabStatus: "loading" | "complete" = "complete";
  let grantActive = true;
  let overlayHiddenCalls: boolean[] = [];
  let indicateCalls: Array<{ kind: string; label: string }> = [];

  const updatedListeners = new Set<UpdatedListener>();
  const removedListeners = new Set<RemovedListener>();

  const emitUpdate = (tabId: number, changeInfo: chrome.tabs.TabChangeInfo) => {
    const tab = {
      id: tabId,
      url: grantActive ? tabUrl : undefined,
      status: tabStatus,
    } as chrome.tabs.Tab;
    for (const fn of updatedListeners) fn(tabId, changeInfo, tab);
  };

  const chromeMock = {
    tabs: {
      onUpdated: {
        addListener: (fn: UpdatedListener) => updatedListeners.add(fn),
        removeListener: (fn: UpdatedListener) => updatedListeners.delete(fn),
      },
      onRemoved: {
        addListener: (fn: RemovedListener) => removedListeners.add(fn),
        removeListener: (fn: RemovedListener) => removedListeners.delete(fn),
      },
      get: vi.fn(async (tabId: number) => ({
        id: tabId,
        url: grantActive ? tabUrl : undefined,
        status: tabStatus,
      })),
      update: vi.fn(async (tabId: number, updateProps: chrome.tabs.UpdateProperties) => {
        if (updateProps.url) {
          tabUrl = updateProps.url;
          tabStatus = "loading";
          emitUpdate(tabId, { status: "loading", url: grantActive ? tabUrl : undefined });
          setTimeout(() => {
            if (options.crossOriginOnNavigate) grantActive = false;
            tabStatus = "complete";
            emitUpdate(tabId, { status: "complete" });
          }, 25);
        }
        return { id: tabId, url: grantActive ? tabUrl : undefined, status: tabStatus };
      }),
      captureVisibleTab: vi.fn(async () => "data:image/jpeg;base64,AQID"),
    },
    scripting: {
      executeScript: vi.fn(
        async (injection: {
          target: { tabId: number };
          world?: string;
          files?: string[];
          func?: (...args: unknown[]) => unknown;
          args?: unknown[];
        }) => {
          if (!grantActive) {
            throw new Error(
              "Cannot access contents of the page. Extension manifest must request permission to access the respective host.",
            );
          }

          if (injection.world === "ISOLATED") {
            return [{ result: undefined }];
          }

          if (injection.files?.includes("page-runtime.js")) {
            return [{ result: undefined }];
          }

          const args = injection.args ?? [];
          // Version check
          if (args.length === 1 && typeof args[0] === "number") {
            return [{ result: true }];
          }
          // setExistingOverlayHidden
          if (args.length === 1 && typeof args[0] === "boolean") {
            overlayHiddenCalls.push(args[0]);
            return [{ result: undefined }];
          }
          // callRuntime(method, callArgs)
          if (args.length === 2 && typeof args[0] === "string" && Array.isArray(args[1])) {
            const [method, callArgs] = args as [string, unknown[]];
            if (method === "snapshot") {
              return [
                {
                  result: {
                    ok: true,
                    result: {
                      type: "snapshot",
                      url: tabUrl,
                      title: "GitHub Settings",
                      yaml: '- button "Generate token" [ref=e1]',
                    },
                  },
                },
              ];
            }
            if (method === "click") {
              if (options.triggerLoadOnClick && options.triggerLoadOnClick !== "none") {
                const tabId = injection.target.tabId;
                tabStatus = "loading";
                tabUrl =
                  options.triggerLoadOnClick === "same-origin"
                    ? "https://github.com/settings/personal-access-tokens/123"
                    : "https://external.example.com/done";
                emitUpdate(tabId, { status: "loading" });
                setTimeout(() => {
                  if (options.triggerLoadOnClick === "cross-origin") grantActive = false;
                  tabStatus = "complete";
                  emitUpdate(tabId, { status: "complete" });
                }, 30);
              }
              return [{ result: { ok: true } }];
            }
            if (method === "indicate") {
              indicateCalls.push({ kind: String(callArgs[0]), label: String(callArgs[1]) });
              return [{ result: { ok: true } }];
            }
            if (method === "syncRecent") {
              return [{ result: { ok: true } }];
            }
          }
          return [{ result: { ok: true } }];
        },
      ),
    },
  };

  vi.stubGlobal("chrome", chromeMock);
  return { chromeMock, overlayHiddenCalls, indicateCalls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("tab-actions same-origin persistence and overlay coordination", () => {
  it("keeps activeTab and returns a fresh snapshot on same-origin browser_navigate", async () => {
    installChromeMock({
      initialUrl: "https://github.com/settings/profile",
      crossOriginOnNavigate: false,
    });

    const outcome = await executeTabCommand(42, 1, {
      type: "browser_navigate",
      url: "https://github.com/settings/personal-access-tokens/new",
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result.type).toBe("snapshot");
      if (outcome.result.type === "snapshot") {
        expect(outcome.result.url).toBe("https://github.com/settings/personal-access-tokens/new");
      }
    }
  });

  it("reports activeTabGrantRevoked when browser_navigate crosses origins", async () => {
    installChromeMock({
      initialUrl: "https://github.com/settings/profile",
      crossOriginOnNavigate: true,
    });

    const outcome = await executeTabCommand(42, 1, {
      type: "browser_navigate",
      url: "https://example.com/other",
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result.type).toBe("navigated");
      if (outcome.result.type === "navigated") {
        expect(outcome.result.activeTabGrantRevoked).toBe(true);
        expect(outcome.result.note).toContain("different origin");
      }
    }
  });

  it("waits for same-origin page load after click and returns the new page snapshot", async () => {
    installChromeMock({
      initialUrl: "https://github.com/settings/personal-access-tokens/new",
      triggerLoadOnClick: "same-origin",
    });

    const outcome = await executeTabCommand(42, 1, {
      type: "browser_click",
      element: "Generate token",
      ref: "e1",
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result.type).toBe("snapshot");
      if (outcome.result.type === "snapshot") {
        expect(outcome.result.url).toBe("https://github.com/settings/personal-access-tokens/123");
      }
    }
  });

  it("reports revocation when a click triggers a cross-origin navigation", async () => {
    installChromeMock({
      initialUrl: "https://github.com/settings/profile",
      triggerLoadOnClick: "cross-origin",
    });

    const outcome = await executeTabCommand(42, 1, {
      type: "browser_click",
      element: "External link",
      ref: "e1",
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result.type).toBe("navigated");
      if (outcome.result.type === "navigated") {
        expect(outcome.result.activeTabGrantRevoked).toBe(true);
      }
    }
  });

  it("temporarily hides the overlay during screenshot capture and flashes indicator afterward", async () => {
    const { overlayHiddenCalls, indicateCalls } = installChromeMock({});

    const outcome = await executeTabCommand(42, 1, {
      type: "browser_take_screenshot",
    });

    expect(outcome.ok).toBe(true);
    expect(overlayHiddenCalls).toEqual([true, false]);
    expect(indicateCalls).toEqual([{ kind: "query", label: "Taking screenshot" }]);
  });
});
