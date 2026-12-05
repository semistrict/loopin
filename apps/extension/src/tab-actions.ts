import type { CommandError, TabCommand, TabCommandResult } from "@loopin/protocol";
import type { LoopinPageRuntime, RuntimeActionResult } from "./page-runtime";
import { PAGE_RUNTIME_VERSION } from "./runtime-version";

export type TabActionOutcome =
  | { ok: true; result: TabCommandResult }
  | { ok: false; error: CommandError };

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

async function ensurePageRuntime(tabId: number): Promise<void> {
  const [check] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: (expectedVersion: number) =>
      (window as Window & { __loopin?: LoopinPageRuntime }).__loopin?.version === expectedVersion,
    args: [PAGE_RUNTIME_VERSION],
  });
  if (check?.result) return;

  await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    files: ["page-runtime.js"],
  });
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

async function captureFreshSnapshot(
  tabId: number,
  onlyInteractive = false,
  includePatterns: string[] | null = null,
): Promise<TabActionOutcome> {
  try {
    const res = await callRuntime<{ ok: true; result: TabCommandResult }>(tabId, "snapshot", [
      onlyInteractive,
      includePatterns,
    ]);
    return res;
  } catch (err) {
    return { ok: false, error: classifyChromeError(err) };
  }
}

async function afterActionSnapshot(tabId: number): Promise<TabActionOutcome> {
  await new Promise((resolve) => setTimeout(resolve, 120));
  const snap = await captureFreshSnapshot(tabId);
  if (!snap.ok && snap.error.code === "ACTIVE_TAB_REQUIRED") {
    return {
      ok: true,
      result: {
        type: "navigated",
        activeTabGrantRevoked: true,
        note: "Action triggered a page navigation, which revoked Chrome's activeTab grant. Ask the user to click the loopin icon once on the tab to resume.",
      },
    };
  }
  return snap;
}

export async function executeTabCommand(
  tabId: number,
  windowId: number | undefined,
  command: TabCommand,
): Promise<TabActionOutcome> {
  try {
    switch (command.type) {
      case "browser_snapshot":
        return await captureFreshSnapshot(
          tabId,
          command.onlyInteractive ?? false,
          command.includePatterns ?? null,
        );

      case "browser_click": {
        const res = await callRuntime(tabId, "click", [command.ref, command.doubleClick ?? false]);
        if (!res.ok) return res;
        return await afterActionSnapshot(tabId);
      }

      case "browser_hover": {
        const res = await callRuntime(tabId, "hover", [command.ref]);
        if (!res.ok) return res;
        return await afterActionSnapshot(tabId);
      }

      case "browser_drag": {
        const res = await callRuntime(tabId, "drag", [command.startRef, command.endRef]);
        if (!res.ok) return res;
        return await afterActionSnapshot(tabId);
      }

      case "browser_select_option": {
        const res = await callRuntime(tabId, "selectOption", [command.ref, command.values]);
        if (!res.ok) return res;
        return await afterActionSnapshot(tabId);
      }

      case "browser_type": {
        const res = await callRuntime(tabId, "type", [
          command.ref,
          command.text,
          command.submit ?? false,
          command.slowly ?? false,
        ]);
        if (!res.ok) return res;
        return await afterActionSnapshot(tabId);
      }

      case "browser_press_key": {
        const res = await callRuntime(tabId, "pressKey", [command.key]);
        if (!res.ok) return res;
        return await afterActionSnapshot(tabId);
      }

      case "browser_navigate": {
        await chrome.tabs.update(tabId, { url: command.url });
        return {
          ok: true,
          result: {
            type: "navigated",
            url: command.url,
            activeTabGrantRevoked: true,
            note: "Navigated tab. Because loopin uses activeTab with zero host permissions, ask the user to click the loopin icon once on the new page to resume.",
          },
        };
      }

      case "browser_navigate_back": {
        await callRuntime(tabId, "historyNav", ["back"]);
        return {
          ok: true,
          result: {
            type: "navigated",
            activeTabGrantRevoked: true,
            note: "Navigated back. If the page changed, ask the user to click the loopin icon once to re-grant activeTab.",
          },
        };
      }

      case "browser_navigate_forward": {
        await callRuntime(tabId, "historyNav", ["forward"]);
        return {
          ok: true,
          result: {
            type: "navigated",
            activeTabGrantRevoked: true,
            note: "Navigated forward. If the page changed, ask the user to click the loopin icon once to re-grant activeTab.",
          },
        };
      }

      case "browser_take_screenshot": {
        // captureVisibleTab captures the active tab of its window; focus the target tab first
        // so multi-tab sessions always screenshot the selected tab.
        await chrome.tabs.update(tabId, { active: true });
        await new Promise((resolve) => setTimeout(resolve, 60));
        const format = command.raw ? "png" : "jpeg";
        const captureOptions: chrome.tabs.CaptureVisibleTabOptions =
          format === "png" ? { format: "png" } : { format: "jpeg", quality: 50 };
        const dataUrl =
          windowId !== undefined
            ? await chrome.tabs.captureVisibleTab(windowId, captureOptions)
            : await chrome.tabs.captureVisibleTab(captureOptions);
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
        return await captureFreshSnapshot(tabId);
      }

      case "browser_evaluate": {
        const res = await callRuntime<{ ok: true; valueJson: string }>(tabId, "evaluate", [
          command.function,
          command.ref ?? null,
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
    }
  } catch (err) {
    return {
      ok: false,
      error: classifyChromeError(err),
    };
  }
}
