import type { ExtensionToServerMessage } from "@loopin/protocol";
import type { TabChangeInfo, TabInfo } from "../platform";
import { getRecentActivityKind } from "../state/activity";
import type { LocalAttachedTab, TabDescriptor } from "../state/store";
import type { PageRuntimeClient } from "../tabs/page-runtime-client";
import type { Connection } from "./connection";
import type { AgentContext } from "./context";
import type { ActivityIndicators } from "./indicators";

/** The tabs the user shared: their records, what the server is told, and their lifecycle. */
export interface SharedTabs {
  /** Applies `updater` to the stored record of `tabId`; null if that tab is not shared. */
  update(tabId: number, updater: (tab: LocalAttachedTab) => LocalAttachedTab): Promise<LocalAttachedTab | null>;
  /** Shares (or re-shares, restoring access to) a tab. */
  attach(tab: TabDescriptor): Promise<void>;
  /** Stops sharing a tab, optionally removing its page overlay too. */
  detach(tabId: number, options: { clearOverlay: boolean }): Promise<void>;
  detachAll(): Promise<void>;
  /** Tells the server about every shared tab, or, in E2EE-only mode, to forget their metadata. */
  announceAll(): Promise<void>;
  handleTabUpdated(tabId: number, change: TabChangeInfo, tab: TabInfo): Promise<void>;
  handleTabRemoved(tabId: number): Promise<void>;
  /** Forgets shared tabs that closed while the agent was not running to hear about it. */
  forgetClosed(): Promise<void>;
}

export function createSharedTabs(
  ctx: AgentContext,
  deps: { connection: Connection; indicators: ActivityIndicators; runtime: PageRuntimeClient },
): SharedTabs {
  const { store, platform } = ctx;
  const { connection, indicators, runtime } = deps;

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

  return {
    update,

    async attach(tab) {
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
    },

    async detach(tabId, { clearOverlay }) {
      await forget(tabId);
      if (clearOverlay) void runtime.destroyOverlay(tabId);
      await indicators.resetTab(tabId);
      await indicators.refresh();
    },

    async detachAll() {
      indicators.forgetAll();
      const { attachedTabs, e2eeOnly } = await store.read();
      for (const tab of attachedTabs) {
        if (!e2eeOnly) connection.send({ type: "tab:detached", tabId: tab.tabId });
        void runtime.destroyOverlay(tab.tabId);
        await indicators.resetTab(tab.tabId);
      }
      await store.saveAttachedTabs([]);
      await indicators.refresh();
    },

    async announceAll() {
      const { attachedTabs, e2eeOnly } = await store.read();
      if (e2eeOnly) {
        // Strict E2EE-only mode: never send plaintext tab metadata to Cloudflare.
        connection.send({ type: "tabs:clear_plaintext" });
        return;
      }
      for (const tab of attachedTabs) connection.send(attachedMessage(tab));
    },

    async handleTabUpdated(tabId, change, tab) {
      const { attachedTabs, e2eeOnly } = await store.read();
      const target = attachedTabs.find((t) => t.tabId === tabId);
      if (!target || !target.activeTabGranted) return;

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
    },

    async handleTabRemoved(tabId) {
      if (await forget(tabId)) await indicators.refresh();
    },

    async forgetClosed() {
      const { attachedTabs } = await store.read();
      for (const { tabId } of attachedTabs) {
        const open = await platform.tabs.get(tabId).then(
          () => true,
          () => false,
        );
        if (!open) await forget(tabId);
      }
    },
  };
}
