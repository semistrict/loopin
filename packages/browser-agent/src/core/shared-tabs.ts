import type { ExtensionToServerMessage } from "@loopin/protocol";
import type { TabChangeInfo, TabInfo } from "../platform";
import { getRecentActivityKind } from "../state/activity";
import type { LocalAttachedTab, TabDescriptor } from "../state/store";
import type { PageRuntimeClient } from "../tabs/page-runtime-client";
import type { Connection } from "./connection";
import type { AgentContext } from "./context";
import type { ActivityIndicators } from "./indicators";

/**
 * The tabs the user shared: their records, what the server is told, and their lifecycle.
 *
 * On `"everyTab"` hosts (`BrowserPlatform.tabSharing`) every open tab is shared while the user is
 * signed in: tabs are added as they open and only leave when they close or the user signs out.
 */
export interface SharedTabs {
  /** Applies `updater` to the stored record of `tabId`; null if that tab is not shared. */
  update(tabId: number, updater: (tab: LocalAttachedTab) => LocalAttachedTab): Promise<LocalAttachedTab | null>;
  /** Shares (or re-shares, restoring access to) a tab. */
  attach(tab: TabDescriptor): Promise<void>;
  /** Stops sharing a tab, optionally removing its page overlay too. */
  detach(tabId: number, options: { clearOverlay: boolean }): Promise<void>;
  detachAll(): Promise<void>;
  /**
   * On `"everyTab"` hosts, records every open tab that is not shared yet (at startup, and when
   * the connection opens, e.g. after sign-in) without telling the server: `announceAll` does, once
   * connected. Does nothing on `"chosen"` hosts or while signed out.
   */
  shareOpenTabs(): Promise<void>;
  /** Tells the server about every shared tab, or, in E2EE-only mode, to forget their metadata. */
  announceAll(): Promise<void>;
  /** Forgets every shared tab locally and removes their overlays (the user signed out). */
  clear(): Promise<void>;
  handleTabUpdated(tabId: number, change: TabChangeInfo, tab: TabInfo): Promise<void>;
  handleTabRemoved(tabId: number): Promise<void>;
  /** Forgets shared tabs that closed while the agent was not running to hear about it. */
  forgetClosed(): Promise<void>;
}

const describeTab = (tab: TabInfo): TabDescriptor => ({
  tabId: tab.tabId,
  windowId: tab.windowId,
  url: tab.url,
  title: tab.title,
  favIconUrl: tab.favIconUrl,
});

export function createSharedTabs(
  ctx: AgentContext,
  deps: { connection: Connection; indicators: ActivityIndicators; runtime: PageRuntimeClient },
): SharedTabs {
  const { store, platform } = ctx;
  const { connection, indicators, runtime } = deps;
  const sharesEveryTab = platform.tabSharing === "everyTab";

  /**
   * Runs read-modify-write sequences on the stored tabs one at a time. Tab events arrive in bursts
   * (an opening tab reports loading, URL, title and completion), and on `"everyTab"` hosts each may
   * share the tab: interleaved, two of them would both find it unshared and store it twice.
   */
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };

  const attachedMessage = (tab: LocalAttachedTab): ExtensionToServerMessage => ({
    type: "tab:attached",
    tab: {
      tabId: tab.tabId,
      browserName: platform.browserName,
      windowId: tab.windowId,
      url: tab.url,
      title: tab.title,
      activeTabGranted: tab.activeTabGranted,
    },
  });

  // The helpers below assume they run inside `exclusive`; the returned methods take it.

  const update: SharedTabs["update"] = async (tabId, updater) => {
    const { attachedTabs } = await store.read();
    let updated: LocalAttachedTab | null = null;
    const next = attachedTabs.map((t) => {
      if (t.tabId !== tabId) return t;
      updated = updater(t);
      return updated;
    });
    if (updated) await store.saveAttachedTabs(next);
    return updated;
  };

  const attach = async (tab: TabDescriptor): Promise<void> => {
    const { attachedTabs, e2eeOnly } = await store.read();
    const existingIdx = attachedTabs.findIndex((t) => t.tabId === tab.tabId);
    const attached: LocalAttachedTab = {
      ...tab,
      activeTabGranted: true,
      activity: attachedTabs[existingIdx]?.activity,
    };
    await store.saveAttachedTabs(
      existingIdx >= 0
        ? attachedTabs.map((t, i) => (i === existingIdx ? attached : t))
        : [...attachedTabs, attached],
    );
    await connection.ensureConnected();
    if (!e2eeOnly) connection.send(attachedMessage(attached));
    await indicators.refresh();
  };

  /** Forgets a tab that closed or that the user stopped sharing; returns whether it was shared. */
  const forget = async (tabId: number): Promise<boolean> => {
    indicators.forget(tabId);
    const { attachedTabs, e2eeOnly } = await store.read();
    if (!attachedTabs.some((t) => t.tabId === tabId)) return false;
    await store.saveAttachedTabs(attachedTabs.filter((t) => t.tabId !== tabId));
    if (!e2eeOnly) connection.send({ type: "tab:detached", tabId });
    return true;
  };

  /** On `activeTab` hosts, a completed load that withholds the URL means access was revoked. */
  const revokeAccess = async (tabId: number, e2eeOnly: boolean): Promise<void> => {
    await update(tabId, (t) => ({ ...t, activeTabGranted: false }));
    if (!e2eeOnly) {
      connection.send({ type: "tab:grant_revoked", tabId, reason: "cross_origin_navigation" });
    }
    await indicators.refresh();
  };

  const handleTabUpdated: SharedTabs["handleTabUpdated"] = async (tabId, change, tab) => {
    const { attachedTabs, e2eeOnly, session } = await store.read();
    const target = attachedTabs.find((t) => t.tabId === tabId);
    if (!target) {
      // A tab opened (or the agent missed it): on `"everyTab"` hosts, share it.
      if (sharesEveryTab && session) await attach(describeTab(tab));
      return;
    }
    if (!target.activeTabGranted) return;

    if (change.status === "complete") {
      // Chrome keeps `activeTab` across same-origin navigations and revokes it on cross-origin
      // ones (or browser pages); with no host or `tabs` permission it then withholds `tab.url`.
      if (!tab.url && platform.tabAccess === "activeTab") {
        await revokeAccess(tabId, e2eeOnly);
        return;
      }

      const recent = getRecentActivityKind(target.activity, Date.now());
      if (recent) {
        void runtime.syncRecentActivity(tabId, recent.kind, recent.at, target.activity?.lastCommandLabel);
      }
    }

    if (
      tab.url &&
      (change.url !== undefined ||
        change.title !== undefined ||
        change.favIconUrl !== undefined ||
        change.status === "complete")
    ) {
      const nextUrl = tab.url;
      const nextTitle = tab.title ?? target.title;
      const nextFavIcon = tab.favIconUrl ?? target.favIconUrl;
      if (nextUrl !== target.url || nextTitle !== target.title || nextFavIcon !== target.favIconUrl) {
        const updated = await update(tabId, (t) => ({
          ...t,
          url: nextUrl,
          title: nextTitle,
          favIconUrl: nextFavIcon,
        }));
        if (updated && !e2eeOnly) connection.send(attachedMessage(updated));
      }
    }
  };

  return {
    update: (tabId, updater) => exclusive(() => update(tabId, updater)),

    attach: (tab) => exclusive(() => attach(tab)),

    detach: (tabId, { clearOverlay }) =>
      exclusive(async () => {
        await forget(tabId);
        if (clearOverlay) void runtime.destroyOverlay(tabId);
        await indicators.resetTab(tabId);
        await indicators.refresh();
      }),

    detachAll: () =>
      exclusive(async () => {
        indicators.forgetAll();
        const { attachedTabs, e2eeOnly } = await store.read();
        for (const tab of attachedTabs) {
          if (!e2eeOnly) connection.send({ type: "tab:detached", tabId: tab.tabId });
          void runtime.destroyOverlay(tab.tabId);
          await indicators.resetTab(tab.tabId);
        }
        await store.saveAttachedTabs([]);
        await indicators.refresh();
      }),

    shareOpenTabs: () =>
      exclusive(async () => {
        if (!sharesEveryTab) return;
        const { attachedTabs, session } = await store.read();
        if (!session) return;
        const shared = new Set(attachedTabs.map((t) => t.tabId));
        const opened = (await platform.tabs.list())
          .filter((tab) => !shared.has(tab.tabId))
          .map((tab): LocalAttachedTab => ({ ...describeTab(tab), activeTabGranted: true }));
        if (opened.length === 0) return;
        await store.saveAttachedTabs([...attachedTabs, ...opened]);
        await indicators.refresh();
      }),

    announceAll: async () => {
      const { attachedTabs, e2eeOnly } = await store.read();
      if (e2eeOnly) {
        // Strict E2EE-only mode: never send plaintext tab metadata to Cloudflare.
        connection.send({ type: "tabs:clear_plaintext" });
        return;
      }
      for (const tab of attachedTabs) connection.send(attachedMessage(tab));
    },

    clear: () =>
      exclusive(async () => {
        indicators.forgetAll();
        const { attachedTabs } = await store.read();
        for (const tab of attachedTabs) {
          void runtime.destroyOverlay(tab.tabId);
          await indicators.resetTab(tab.tabId);
        }
        await store.saveAttachedTabs([]);
      }),

    handleTabUpdated: (tabId, change, tab) => exclusive(() => handleTabUpdated(tabId, change, tab)),

    handleTabRemoved: (tabId) =>
      exclusive(async () => {
        if (await forget(tabId)) await indicators.refresh();
      }),

    forgetClosed: () =>
      exclusive(async () => {
        const { attachedTabs } = await store.read();
        for (const { tabId } of attachedTabs) {
          const open = await platform.tabs.get(tabId).then(
            () => true,
            () => false,
          );
          if (!open) await forget(tabId);
        }
      }),
  };
}
