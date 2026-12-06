import type { CommandError, TabCommand, TabCommandResult } from "@loopin/protocol";
import { classifyCommand, type ActivityKind } from "./activity";
import { STOP_EVENT_NAME } from "./page-indicator";
import type { LoopinPageRuntime, RuntimeActionResult } from "./page-runtime";
import { PAGE_RUNTIME_VERSION } from "./runtime-version";

export type TabActionOutcome =
  | { ok: true; result: TabCommandResult }
  | { ok: false; error: CommandError };

const NAV_WAIT_TIMEOUT_MS = 10_000;
const NAV_START_SETTLE_MS = 380;

export function classifyChromeError(err: unknown): CommandError {
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();

  if (
    lower.includes("cannot access a chrome://") ||
    lower.includes("cannot access a chrome-extension://") ||
    lower.includes("extensions gallery cannot be scripted") ||
    lower.includes('cannot access contents of url "chrome') ||
    lower.includes('cannot access contents of url "edge') ||
    lower.includes('cannot access contents of url "about:')
  ) {
    return {
      code: "RESTRICTED_URL",
      message: `Chrome blocks scripting on restricted pages: ${message}`,
    };
  }

  if (
    lower.includes("cannot access contents of") ||
    lower.includes("missing host permission") ||
    lower.includes("either the '<all_urls>' or 'activetab' permission is required") ||
    lower.includes("activetab")
  ) {
    return {
      code: "ACTIVE_TAB_REQUIRED",
      message:
        "activeTab permission is required for this page. Click the loopin extension icon on the tab to grant access.",
    };
  }

  if (lower.includes("no tab with id")) {
    return {
      code: "TAB_NOT_FOUND",
      message: `Target tab is no longer open: ${message}`,
    };
  }

  return {
    code: "EXECUTION_FAILED",
    message,
  };
}

export function isTransientNavigationError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("frame with id") ||
    lower.includes("frame was removed") ||
    lower.includes("no frame with id") ||
    lower.includes("back/forward cache") ||
    lower.includes("tab was navigated")
  );
}

interface TabLoadWatcher {
  didStartLoading(): boolean;
  waitForNavigation(options?: { settleMs?: number; timeoutMs?: number }): Promise<void>;
  waitIfLoading(timeoutMs?: number): Promise<boolean>;
  dispose(): void;
}

function createTabLoadWatcher(tabId: number): TabLoadWatcher {
  let sawLoading = false;
  let sawCompleteAfterLoading = false;
  let sawAnyComplete = false;
  let removed = false;
  const waiters: Array<() => void> = [];

  const notify = () => {
    while (waiters.length > 0) {
      waiters.shift()?.();
    }
  };

  const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo) => {
    if (updatedTabId !== tabId) return;
    if (changeInfo.status === "loading") {
      sawLoading = true;
      sawCompleteAfterLoading = false;
    } else if (changeInfo.status === "complete") {
      sawAnyComplete = true;
      if (sawLoading) sawCompleteAfterLoading = true;
      notify();
    }
  };

  const onRemoved = (removedTabId: number) => {
    if (removedTabId !== tabId) return;
    removed = true;
    notify();
  };

  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);

  const waitUntil = (predicate: () => boolean, timeoutMs: number): Promise<void> => {
    if (predicate()) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      const check = () => {
        if (predicate()) finish();
        else if (!done) waiters.push(check);
      };
      waiters.push(check);
    });
  };

  return {
    didStartLoading() {
      return sawLoading || sawAnyComplete;
    },

    async waitForNavigation(options) {
      const settleMs = options?.settleMs ?? NAV_START_SETTLE_MS;
      const timeoutMs = options?.timeoutMs ?? NAV_WAIT_TIMEOUT_MS;
      if (removed || sawCompleteAfterLoading) return;

      // Give Chrome a moment to begin loading; handles SPA/hash-only updates without stalling.
      await waitUntil(() => removed || sawCompleteAfterLoading || sawAnyComplete, settleMs);
      if (removed || sawCompleteAfterLoading) return;

      let tabLoading = sawLoading;
      if (!tabLoading) {
        try {
          const tab = await chrome.tabs.get(tabId);
          tabLoading = tab.status === "loading";
        } catch {
          return;
        }
      }
      if (!tabLoading) return;

      await waitUntil(() => removed || sawCompleteAfterLoading || sawAnyComplete, timeoutMs);
    },

    async waitIfLoading(timeoutMs = NAV_WAIT_TIMEOUT_MS) {
      if (removed) return false;
      if (sawCompleteAfterLoading) return true;

      let loading = sawLoading;
      if (!loading) {
        try {
          const tab = await chrome.tabs.get(tabId);
          loading = tab.status === "loading";
          if (loading) sawLoading = true;
        } catch {
          return false;
        }
      }
      if (!loading) return false;

      await waitUntil(() => removed || sawCompleteAfterLoading || sawAnyComplete, timeoutMs);
      return true;
    },

    dispose() {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      notify();
    },
  };
}

async function waitIfTabCurrentlyLoading(tabId: number): Promise<void> {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status !== "loading") return;
  } catch {
    return;
  }
  const watcher = createTabLoadWatcher(tabId);
  try {
    await watcher.waitIfLoading(NAV_WAIT_TIMEOUT_MS);
  } finally {
    watcher.dispose();
  }
}

async function ensureStopBridge(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    func: (eventName: string) => {
      const w = window as Window & { __loopinStopBridgeInstalled?: boolean };
      if (w.__loopinStopBridgeInstalled) return;
      w.__loopinStopBridgeInstalled = true;
      window.addEventListener(eventName, () => {
        try {
          void chrome.runtime.sendMessage({ type: "tab_detach_self" });
        } catch {
          // Extension may have been reloaded
        }
      });
    },
    args: [STOP_EVENT_NAME],
  });
}

async function ensurePageRuntime(tabId: number): Promise<void> {
  await waitIfTabCurrentlyLoading(tabId);

  const [check] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: (expectedVersion: number) =>
      (window as Window & { __loopin?: LoopinPageRuntime }).__loopin?.version === expectedVersion,
    args: [PAGE_RUNTIME_VERSION],
  });
  if (!check?.result) {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      files: ["page-runtime.js"],
    });
  }

  await ensureStopBridge(tabId);
}

async function callRuntime<T extends { ok: true } = { ok: true }>(
  tabId: number,
  method: keyof LoopinPageRuntime,
  args: unknown[],
): Promise<RuntimeActionResult<T>> {
  await ensurePageRuntime(tabId);
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: async (m: string, callArgs: unknown[]) => {
      const rt = (window as Window & { __loopin?: Record<string, (...a: unknown[]) => unknown> })
        .__loopin;
      if (!rt || typeof rt[m] !== "function") {
        return {
          ok: false,
          error: {
            code: "EXECUTION_FAILED",
            message: `loopin page runtime method "${m}" is unavailable`,
          },
        };
      }
      try {
        return await rt[m](...callArgs);
      } catch (err) {
        return {
          ok: false,
          error: {
            code: "EXECUTION_FAILED",
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    },
    args: [method, args],
  });

  return (
    (res?.result as RuntimeActionResult<T> | undefined) ?? {
      ok: false,
      error: { code: "EXECUTION_FAILED", message: `No result returned from runtime.${method}` },
    }
  );
}

async function setExistingOverlayHidden(tabId: number, hidden: boolean): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: (isHidden: boolean) => {
        (window as Window & { __loopin?: LoopinPageRuntime }).__loopin?.setOverlayHidden?.(isHidden);
      },
      args: [hidden],
    });
  } catch {
    // Best-effort only; never fail screenshots if page cannot be scripted yet
  }
}

export async function syncPageRecentActivity(
  tabId: number,
  kind: ActivityKind,
  at: number,
  label?: string,
): Promise<void> {
  try {
    await callRuntime(tabId, "syncRecent", [kind, at, label]);
  } catch {
    // Best-effort only (e.g. tab navigated cross-origin or closed)
  }
}

export async function clearPageOverlay(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => {
        (window as Window & { __loopin?: LoopinPageRuntime }).__loopin?.destroyOverlay?.();
      },
    });
  } catch {
    // Best-effort only; tab may have closed or lost activeTab
  }
}

async function captureFreshSnapshot(
  tabId: number,
  onlyInteractive = false,
  includePatterns: string[] | null = null,
  showIndicator = true,
): Promise<TabActionOutcome> {
  try {
    const res = await callRuntime<{ ok: true; result: TabCommandResult }>(tabId, "snapshot", [
      onlyInteractive,
      includePatterns,
      showIndicator,
    ]);
    return res;
  } catch (err) {
    return { ok: false, error: classifyChromeError(err) };
  }
}

function crossOriginNavigatedOutcome(url?: string, prefix = "Navigated"): TabActionOutcome {
  return {
    ok: true,
    result: {
      type: "navigated",
      url,
      activeTabGrantRevoked: true,
      note: `${prefix} to a different origin, which revoked Chrome's activeTab grant. Ask the user to click the loopin icon once on the tab to resume.`,
    },
  };
}

async function afterActionSnapshot(
  tabId: number,
  watcher: TabLoadWatcher,
  actionKind: ActivityKind,
  actionLabel: string,
): Promise<TabActionOutcome> {
  await new Promise((resolve) => setTimeout(resolve, 120));
  const waitedForLoad = await watcher.waitIfLoading(NAV_WAIT_TIMEOUT_MS);
  const navigatedSamePage = waitedForLoad || watcher.didStartLoading();

  let snap = await captureFreshSnapshot(tabId, false, null, false);
  if (!snap.ok && isTransientNavigationError(snap.error.message)) {
    await watcher.waitIfLoading(NAV_WAIT_TIMEOUT_MS);
    await new Promise((resolve) => setTimeout(resolve, 100));
    snap = await captureFreshSnapshot(tabId, false, null, false);
  }

  if (snap.ok && navigatedSamePage) {
    // Re-sync the top pill on the newly loaded same-origin document so recent activity stays visible.
    await syncPageRecentActivity(tabId, actionKind, Date.now(), actionLabel);
    return snap;
  }

  if (!snap.ok && snap.error.code === "ACTIVE_TAB_REQUIRED") {
    return crossOriginNavigatedOutcome(undefined, "Action navigated");
  }
  return snap;
}

export async function executeTabCommand(
  tabId: number,
  windowId: number | undefined,
  command: TabCommand,
): Promise<TabActionOutcome> {
  const { kind, label } = classifyCommand(command);

  try {
    switch (command.type) {
      case "browser_snapshot":
        return await captureFreshSnapshot(
          tabId,
          command.onlyInteractive ?? false,
          command.includePatterns ?? null,
          true,
        );

      case "browser_click": {
        const watcher = createTabLoadWatcher(tabId);
        try {
          const res = await callRuntime(tabId, "click", [
            command.ref,
            command.doubleClick ?? false,
            label,
          ]);
          if (!res.ok) return res;
          return await afterActionSnapshot(tabId, watcher, kind, label);
        } finally {
          watcher.dispose();
        }
      }

      case "browser_hover": {
        const watcher = createTabLoadWatcher(tabId);
        try {
          const res = await callRuntime(tabId, "hover", [command.ref, label]);
          if (!res.ok) return res;
          return await afterActionSnapshot(tabId, watcher, kind, label);
        } finally {
          watcher.dispose();
        }
      }

      case "browser_drag": {
        const watcher = createTabLoadWatcher(tabId);
        try {
          const res = await callRuntime(tabId, "drag", [command.startRef, command.endRef, label]);
          if (!res.ok) return res;
          return await afterActionSnapshot(tabId, watcher, kind, label);
        } finally {
          watcher.dispose();
        }
      }

      case "browser_select_option": {
        const watcher = createTabLoadWatcher(tabId);
        try {
          const res = await callRuntime(tabId, "selectOption", [command.ref, command.values, label]);
          if (!res.ok) return res;
          return await afterActionSnapshot(tabId, watcher, kind, label);
        } finally {
          watcher.dispose();
        }
      }

      case "browser_type": {
        const watcher = createTabLoadWatcher(tabId);
        try {
          const res = await callRuntime(tabId, "type", [
            command.ref,
            command.text,
            command.submit ?? false,
            command.slowly ?? false,
            label,
          ]);
          if (!res.ok) return res;
          return await afterActionSnapshot(tabId, watcher, kind, label);
        } finally {
          watcher.dispose();
        }
      }

      case "browser_press_key": {
        const watcher = createTabLoadWatcher(tabId);
        try {
          const res = await callRuntime(tabId, "pressKey", [command.key]);
          if (!res.ok) return res;
          return await afterActionSnapshot(tabId, watcher, kind, label);
        } finally {
          watcher.dispose();
        }
      }

      case "browser_navigate": {
        const watcher = createTabLoadWatcher(tabId);
        try {
          await chrome.tabs.update(tabId, { url: command.url });
          await watcher.waitForNavigation();
          const snap = await captureFreshSnapshot(tabId, false, null, false);
          if (snap.ok) {
            await syncPageRecentActivity(tabId, kind, Date.now(), label);
            return snap;
          }
          if (snap.error.code === "ACTIVE_TAB_REQUIRED") {
            return crossOriginNavigatedOutcome(command.url, "Navigated");
          }
          return snap;
        } finally {
          watcher.dispose();
        }
      }

      case "browser_navigate_back":
      case "browser_navigate_forward": {
        const direction = command.type === "browser_navigate_back" ? "back" : "forward";
        const watcher = createTabLoadWatcher(tabId);
        try {
          const navRes = await callRuntime(tabId, "historyNav", [direction]);
          if (!navRes.ok) return navRes;
          await watcher.waitForNavigation();
          const snap = await captureFreshSnapshot(tabId, false, null, false);
          if (snap.ok) {
            await syncPageRecentActivity(tabId, kind, Date.now(), label);
            return snap;
          }
          if (snap.error.code === "ACTIVE_TAB_REQUIRED") {
            return crossOriginNavigatedOutcome(
              undefined,
              direction === "back" ? "Navigated back" : "Navigated forward",
            );
          }
          return snap;
        } finally {
          watcher.dispose();
        }
      }

      case "browser_take_screenshot": {
        // captureVisibleTab captures the active tab of its window; focus the target tab first
        // so multi-tab sessions always screenshot the selected tab.
        await chrome.tabs.update(tabId, { active: true });
        await setExistingOverlayHidden(tabId, true);
        await new Promise((resolve) => setTimeout(resolve, 60));
        let dataUrl: string;
        try {
          const format = command.raw ? "png" : "jpeg";
          const captureOptions: chrome.tabs.CaptureVisibleTabOptions =
            format === "png" ? { format: "png" } : { format: "jpeg", quality: 50 };
          dataUrl =
            windowId !== undefined
              ? await chrome.tabs.captureVisibleTab(windowId, captureOptions)
              : await chrome.tabs.captureVisibleTab(captureOptions);
        } finally {
          await setExistingOverlayHidden(tabId, false);
        }
        try {
          await callRuntime(tabId, "indicate", ["query", label]);
        } catch {
          // Best-effort visual feedback after capture
        }
        const format = command.raw ? "png" : "jpeg";
        const commaIdx = dataUrl.indexOf(",");
        const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
        return {
          ok: true,
          result: {
            type: "screenshot",
            mimeType: format === "png" ? "image/png" : "image/jpeg",
            base64,
          },
        };
      }

      case "browser_wait_for": {
        const res = await callRuntime(tabId, "waitFor", [
          command.time ?? null,
          command.text ?? null,
          command.textGone ?? null,
        ]);
        if (!res.ok) return res;
        return await captureFreshSnapshot(tabId, false, null, false);
      }

      case "browser_evaluate": {
        const res = await callRuntime<{ ok: true; valueJson: string }>(tabId, "evaluate", [
          command.function,
          command.ref ?? null,
          label,
        ]);
        if (!res.ok) return res;
        return {
          ok: true,
          result: {
            type: "evaluate",
            valueJson: res.valueJson,
          },
        };
      }

      case "browser_done": {
        const res = await callRuntime(tabId, "done", [label]);
        if (!res.ok) return res;
        return { ok: true, result: { type: "done" } };
      }
    }
  } catch (err) {
    return {
      ok: false,
      error: classifyChromeError(err),
    };
  }
}
