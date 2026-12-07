import type { CommandError, TabCommand, TabCommandResult } from "@loopin/protocol";
import type { BrowserPlatform } from "../platform";
import { classifyCommand, type ActivityKind } from "../state/activity";
import type { PageRuntimeClient } from "./page-runtime-client";
import { createTabLoadWatcher, NAV_WAIT_TIMEOUT_MS, type TabLoadWatcher } from "./tab-load-watcher";
import { cropToElement, IMAGE_MIME_TYPES, type CropToElement, type ImageEncoding } from "./viewport-image";

type ScreenshotCommand = Extract<TabCommand, { type: "browser_take_screenshot" }>;

export type TabActionOutcome =
  | { ok: true; result: TabCommandResult }
  | { ok: false; error: CommandError };

/** The part of the platform that executing tab commands needs. */
export type TabActionPlatform = Pick<
  BrowserPlatform,
  "tabAccess" | "tabs" | "captureScreenshot" | "classifyError" | "isTransientNavigationError"
>;

export interface TabCommandExecutor {
  execute(tabId: number, command: TabCommand): Promise<TabActionOutcome>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createTabCommandExecutor(
  platform: TabActionPlatform,
  runtime: PageRuntimeClient,
  crop: CropToElement = cropToElement,
): TabCommandExecutor {
  const failure = (err: unknown): TabActionOutcome => ({ ok: false, error: platform.classifyError(err) });

  /**
   * On `activeTab` hosts a scripting refusal right after a navigation means the tab left the
   * origin the user granted. Hosts with permanent access never revoke, so the error stands.
   */
  const lostAccess = (outcome: TabActionOutcome): boolean =>
    platform.tabAccess === "activeTab" && !outcome.ok && outcome.error.code === "ACTIVE_TAB_REQUIRED";

  const crossOriginNavigated = (url?: string, prefix = "Navigated"): TabActionOutcome => ({
    ok: true,
    result: {
      type: "navigated",
      url,
      activeTabGrantRevoked: true,
      note: `${prefix} to a different origin, which revoked Chrome's activeTab grant. Ask the user to click the loopin icon once on the tab to resume.`,
    },
  });

  const takeSnapshot = (
    tabId: number,
    onlyInteractive: boolean,
    includePatterns: string[] | null,
    showIndicator: boolean,
  ): Promise<TabActionOutcome> =>
    runtime.call(tabId, "snapshot", [onlyInteractive, includePatterns, showIndicator]);

  const freshSnapshot = async (tabId: number): Promise<TabActionOutcome> => {
    try {
      return await takeSnapshot(tabId, false, null, false);
    } catch (err) {
      return failure(err);
    }
  };

  /** Snapshot after a page action, retrying once if the document was replaced mid-call. */
  const snapshotAfterAction = async (tabId: number, watcher: TabLoadWatcher): Promise<TabActionOutcome> => {
    try {
      return await takeSnapshot(tabId, false, null, false);
    } catch (err) {
      if (!platform.isTransientNavigationError(err)) return failure(err);
    }
    await watcher.waitIfLoading(NAV_WAIT_TIMEOUT_MS);
    await sleep(100);
    return freshSnapshot(tabId);
  };

  const afterActionSnapshot = async (
    tabId: number,
    watcher: TabLoadWatcher,
    actionKind: ActivityKind,
    actionLabel: string,
  ): Promise<TabActionOutcome> => {
    await sleep(120);
    const waitedForLoad = await watcher.waitIfLoading(NAV_WAIT_TIMEOUT_MS);
    const navigatedSamePage = waitedForLoad || watcher.didStartLoading();

    const snap = await snapshotAfterAction(tabId, watcher);
    if (snap.ok && navigatedSamePage) {
      // Re-sync the top pill on the newly loaded document so recent activity stays visible.
      await runtime.syncRecentActivity(tabId, actionKind, Date.now(), actionLabel);
      return snap;
    }
    if (lostAccess(snap)) return crossOriginNavigated(undefined, "Action navigated");
    return snap;
  };

  /** Runs a page action that may navigate, then reports the resulting page. */
  const pageAction = async (
    tabId: number,
    kind: ActivityKind,
    label: string,
    act: () => Promise<TabActionOutcome | { ok: true }>,
  ): Promise<TabActionOutcome> => {
    const watcher = createTabLoadWatcher(platform.tabs, tabId);
    try {
      const res = await act();
      if (!res.ok) return res;
      return await afterActionSnapshot(tabId, watcher, kind, label);
    } finally {
      watcher.dispose();
    }
  };

  /** Starts a navigation, waits for it, and reports the new page. */
  const navigation = async (
    tabId: number,
    kind: ActivityKind,
    label: string,
    start: () => Promise<TabActionOutcome | { ok: true }>,
    crossOrigin: { url?: string; prefix: string },
  ): Promise<TabActionOutcome> => {
    const watcher = createTabLoadWatcher(platform.tabs, tabId);
    try {
      const started = await start();
      if (!started.ok) return started;
      await watcher.waitForNavigation();
      const snap = await freshSnapshot(tabId);
      if (snap.ok) {
        await runtime.syncRecentActivity(tabId, kind, Date.now(), label);
        return snap;
      }
      if (lostAccess(snap)) return crossOriginNavigated(crossOrigin.url, crossOrigin.prefix);
      return snap;
    } finally {
      watcher.dispose();
    }
  };

  /** Captures the viewport with loopin's own overlay hidden, so it never covers the page. */
  const captureViewport = async (tabId: number, encoding: ImageEncoding): Promise<string> => {
    await runtime.setOverlayHidden(tabId, true);
    await sleep(60);
    try {
      return await platform.captureScreenshot(tabId, encoding.format, encoding.quality);
    } finally {
      await runtime.setOverlayHidden(tabId, false);
    }
  };

  const screenshot = async (tabId: number, command: ScreenshotCommand, label: string): Promise<TabActionOutcome> => {
    const encoding: ImageEncoding = command.raw ? { format: "png" } : { format: "jpeg", quality: 50 };
    let base64: string;
    let note: string | undefined;
    if (command.ref === undefined) {
      base64 = await captureViewport(tabId, encoding);
    } else {
      const prepared = await runtime.call(tabId, "prepareElementCapture", [command.ref]);
      if (!prepared.ok) return prepared;
      const { capture } = prepared;
      // Capture losslessly, so the crop is the only lossy encoding.
      base64 = await crop(await captureViewport(tabId, { format: "png" }), capture, encoding);
      if (capture.truncated) {
        note = "The element does not fit in the viewport: the screenshot shows only its visible part.";
      }
    }
    try {
      await runtime.call(tabId, "indicate", ["query", label]);
    } catch {
      // Best-effort visual feedback after capture
    }
    return {
      ok: true,
      result: { type: "screenshot", mimeType: IMAGE_MIME_TYPES[encoding.format], base64, ...(note && { note }) },
    };
  };

  const run = async (tabId: number, command: TabCommand): Promise<TabActionOutcome> => {
    const { kind, label } = classifyCommand(command);

    switch (command.type) {
      case "browser_snapshot":
        try {
          return await takeSnapshot(
            tabId,
            command.onlyInteractive ?? false,
            command.includePatterns ?? null,
            true,
          );
        } catch (err) {
          return failure(err);
        }

      case "browser_click":
        return pageAction(tabId, kind, label, () =>
          runtime.call(tabId, "click", [command.ref, command.doubleClick ?? false, label]),
        );

      case "browser_hover":
        return pageAction(tabId, kind, label, () => runtime.call(tabId, "hover", [command.ref, label]));

      case "browser_drag":
        return pageAction(tabId, kind, label, () =>
          runtime.call(tabId, "drag", [command.startRef, command.endRef, label]),
        );

      case "browser_select_option":
        return pageAction(tabId, kind, label, () =>
          runtime.call(tabId, "selectOption", [command.ref, command.values, label]),
        );

      case "browser_type":
        return pageAction(tabId, kind, label, () =>
          runtime.call(tabId, "type", [
            command.ref,
            command.text,
            command.submit ?? false,
            command.slowly ?? false,
            label,
          ]),
        );

      case "browser_press_key":
        return pageAction(tabId, kind, label, () => runtime.call(tabId, "pressKey", [command.key]));

      case "browser_navigate":
        return navigation(
          tabId,
          kind,
          label,
          async () => {
            await platform.tabs.navigate(tabId, command.url);
            return { ok: true };
          },
          { url: command.url, prefix: "Navigated" },
        );

      case "browser_navigate_back":
      case "browser_navigate_forward": {
        const direction = command.type === "browser_navigate_back" ? "back" : "forward";
        return navigation(tabId, kind, label, () => runtime.call(tabId, "historyNav", [direction]), {
          prefix: direction === "back" ? "Navigated back" : "Navigated forward",
        });
      }

      case "browser_take_screenshot":
        return screenshot(tabId, command, label);

      case "browser_wait_for": {
        const res = await runtime.call(tabId, "waitFor", [
          command.time ?? null,
          command.text ?? null,
          command.textGone ?? null,
        ]);
        if (!res.ok) return res;
        return freshSnapshot(tabId);
      }

      case "browser_evaluate": {
        const res = await runtime.call(tabId, "evaluate", [command.function, command.ref ?? null, label]);
        if (!res.ok) return res;
        return { ok: true, result: { type: "evaluate", valueJson: res.valueJson } };
      }

      case "browser_done": {
        const res = await runtime.call(tabId, "done", [label]);
        if (!res.ok) return res;
        return { ok: true, result: { type: "done" } };
      }
    }
  };

  return {
    async execute(tabId, command) {
      try {
        return await run(tabId, command);
      } catch (err) {
        return failure(err);
      }
    },
  };
}
