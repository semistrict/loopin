import type { ActivityKind } from "../state/activity";
import type { BrowserTabs, PageScripting } from "../platform";
import {
  PAGE_RUNTIME_VERSION,
  type LoopinPageRuntime,
  type PageRuntimeMethod,
} from "../page/runtime-api";
import { waitIfTabCurrentlyLoading } from "./tab-load-watcher";

type RuntimeResult<M extends PageRuntimeMethod> = Awaited<ReturnType<LoopinPageRuntime[M]>>;

/** Typed calls into a tab's `window.__loopin`, injecting the runtime when missing or stale. */
export interface PageRuntimeClient {
  /** Waits out a load in progress, ensures a current runtime, then calls `method`. */
  call<M extends PageRuntimeMethod>(
    tabId: number,
    method: M,
    args: Parameters<LoopinPageRuntime[M]>,
  ): Promise<RuntimeResult<M>>;
  /** Re-shows recent agent activity in the page's top pill. Best-effort. */
  syncRecentActivity(tabId: number, kind: ActivityKind, at: number, label?: string): Promise<void>;
  /** Hides or shows an overlay already on the page, never injecting one. Best-effort. */
  setOverlayHidden(tabId: number, hidden: boolean): Promise<void>;
  /** Removes an overlay already on the page, never injecting one. Best-effort. */
  destroyOverlay(tabId: number): Promise<void>;
}

export function createPageRuntimeClient(platform: {
  tabs: BrowserTabs;
  scripting: PageScripting;
}): PageRuntimeClient {
  const { tabs, scripting } = platform;

  const ensureRuntime = async (tabId: number): Promise<void> => {
    await waitIfTabCurrentlyLoading(tabs, tabId);
    await scripting.ensureRuntime(tabId, PAGE_RUNTIME_VERSION);
  };

  /** Calls a method only if a runtime is already on the page, swallowing every failure. */
  const callIfPresent = async (tabId: number, method: PageRuntimeMethod, args: unknown[]) => {
    try {
      await scripting.callRuntime(tabId, method, args, "skip");
    } catch {
      // Best-effort only; the tab may have closed or become unscriptable
    }
  };

  const call = async <M extends PageRuntimeMethod>(
    tabId: number,
    method: M,
    args: Parameters<LoopinPageRuntime[M]>,
  ): Promise<RuntimeResult<M>> => {
    await ensureRuntime(tabId);
    const result = await scripting.callRuntime(tabId, method, args, "error");
    return (result ?? {
      ok: false,
      error: { code: "EXECUTION_FAILED", message: `No result returned from runtime.${method}` },
    }) as RuntimeResult<M>;
  };

  const client: PageRuntimeClient = {
    call,

    async syncRecentActivity(tabId, kind, at, label) {
      try {
        await client.call(tabId, "syncRecent", [kind, at, label]);
      } catch {
        // Best-effort only (e.g. tab navigated cross-origin or closed)
      }
    },

    setOverlayHidden: (tabId, hidden) => callIfPresent(tabId, "setOverlayHidden", [hidden]),
    destroyOverlay: (tabId) => callIfPresent(tabId, "destroyOverlay", []),
  };
  return client;
}
