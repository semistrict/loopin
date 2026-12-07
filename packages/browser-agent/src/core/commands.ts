import {
  formatTabShareId,
  type CommandError,
  type EncryptedRpcRequest,
  type EncryptedRpcResponse,
  type TabCommand,
} from "@loopin/protocol";
import { classifyCommand, recordCommandActivity } from "../state/activity";
import type { LocalAttachedTab } from "../state/store";
import type { TabActionOutcome, TabCommandExecutor } from "../tabs/tab-actions";
import type { Connection } from "./connection";
import type { AgentContext } from "./context";
import type { ActivityIndicators } from "./indicators";
import type { SharedTabs } from "./shared-tabs";

/** Runs agent commands on shared tabs, for hosted MCP (plaintext) and for E2EE CLIs. */
export interface CommandRunner {
  /** A `command:dispatch` from the backend's hosted MCP server. */
  handleHostedCommand(commandId: string, tabId: number, command: TabCommand): Promise<void>;
  /** A decrypted RPC from a paired or certified CLI. */
  executeEncryptedRpc(rpc: EncryptedRpcRequest): Promise<EncryptedRpcResponse>;
}

export function createCommandRunner(
  ctx: AgentContext,
  deps: {
    connection: Connection;
    indicators: ActivityIndicators;
    sharedTabs: SharedTabs;
    executor: TabCommandExecutor;
  },
): CommandRunner {
  const { store, platform } = ctx;
  const { connection, indicators, sharedTabs, executor } = deps;

  /** Executes a command while showing it as in flight, then records what it did to the tab. */
  const runTracked = async (tabId: number, command: TabCommand): Promise<TabActionOutcome> => {
    const { kind, label } = classifyCommand(command);
    const startedAt = Date.now();

    indicators.begin(tabId, kind, label);
    await sharedTabs.update(tabId, (tab) => ({
      ...tab,
      activity: recordCommandActivity(tab.activity, kind, label, startedAt),
    }));
    await indicators.refresh();

    let outcome: TabActionOutcome;
    try {
      outcome = await executor.execute(tabId, command);
    } finally {
      indicators.end(tabId);
    }

    const completedAt = Date.now();
    const withActivity = (t: LocalAttachedTab): LocalAttachedTab => ({
      ...t,
      activity: recordCommandActivity(t.activity, kind, label, completedAt),
    });

    if (outcome.ok) {
      const { result } = outcome;
      if (result.type === "navigated") {
        // Only `activeTab` hosts answer with `navigated`: the navigation revoked access.
        await sharedTabs.update(tabId, (t) => ({
          ...withActivity(t),
          url: result.url ?? t.url,
          activeTabGranted: false,
        }));
      } else if (result.type === "snapshot") {
        await sharedTabs.update(tabId, (t) => ({
          ...withActivity(t),
          url: result.url,
          title: result.title,
          activeTabGranted: true,
        }));
      } else {
        await sharedTabs.update(tabId, withActivity);
      }
    } else if (outcome.error.code === "ACTIVE_TAB_REQUIRED" && platform.tabAccess === "activeTab") {
      await sharedTabs.update(tabId, (t) => ({ ...t, activeTabGranted: false }));
    }

    await indicators.refresh();
    return outcome;
  };

  /** The tab an encrypted RPC addresses: by ID, by URL, or the first accessible shared tab. */
  const resolveRpcTarget = (
    rpc: Exclude<EncryptedRpcRequest, { type: "tabs:list" }>,
    attachedTabs: LocalAttachedTab[],
  ): LocalAttachedTab | undefined => {
    if (rpc.tabId !== undefined) return attachedTabs.find((t) => t.tabId === rpc.tabId);
    if (rpc.tabUrl !== undefined) {
      return (
        attachedTabs.find((t) => t.url === rpc.tabUrl && t.activeTabGranted) ??
        attachedTabs.find((t) => t.url === rpc.tabUrl)
      );
    }
    return attachedTabs.find((t) => t.activeTabGranted) ?? attachedTabs[0];
  };

  return {
    async handleHostedCommand(commandId, tabId, command) {
      const { e2eeOnly } = await store.read();
      if (e2eeOnly) {
        connection.send({
          type: "command:error",
          commandId,
          ok: false,
          error: {
            code: "E2EE_REQUIRED",
            message:
              "This browser is in end-to-end encrypted mode and refuses unencrypted hosted MCP commands. Use a paired loopin CLI instead.",
          },
        });
        return;
      }

      const outcome = await runTracked(tabId, command);
      if (outcome.ok) {
        connection.send({ type: "command:response", commandId, ok: true, result: outcome.result });
      } else {
        connection.send({ type: "command:error", commandId, ok: false, error: outcome.error });
      }
    },

    async executeEncryptedRpc(rpc) {
      const { attachedTabs, browserPrefix: storedPrefix } = await store.read();
      const browserPrefix = storedPrefix ?? "0";

      if (rpc.type === "tabs:list") {
        return {
          type: "tabs:list",
          browserPrefix,
          browserName: platform.browserName,
          tabs: attachedTabs.map((tab) => ({
            tabId: tab.tabId,
            shareId: formatTabShareId(browserPrefix, tab.tabId),
            windowId: tab.windowId,
            url: tab.url,
            title: tab.title,
            activeTabGranted: tab.activeTabGranted,
          })),
        };
      }

      const target = resolveRpcTarget(rpc, attachedTabs);
      if (!target) {
        const error: CommandError = {
          code: "TAB_NOT_FOUND",
          message:
            rpc.tabId !== undefined
              ? `Tab ${formatTabShareId(browserPrefix, rpc.tabId)} is not shared in this browser.`
              : platform.tabSharing === "everyTab"
                ? `No tab is open in ${platform.browserName}. Open a page in it first.`
                : "No browser tab is shared. Ask the user to open loopin on a tab and switch it on.",
        };
        return { type: "tab:command:error", tabId: rpc.tabId, error };
      }

      if (rpc.command.type !== "browser_navigate" && !target.activeTabGranted) {
        return {
          type: "tab:command:error",
          tabId: target.tabId,
          error: {
            code: "ACTIVE_TAB_REQUIRED",
            message:
              "activeTab permission was revoked (for example after navigation). Ask the user to click the loopin extension icon once on the tab to resume access.",
          },
        };
      }

      const outcome = await runTracked(target.tabId, rpc.command);
      if (outcome.ok) {
        return {
          type: "tab:command:result",
          tabId: target.tabId,
          shareId: formatTabShareId(browserPrefix, target.tabId),
          result: outcome.result,
        };
      }
      return { type: "tab:command:error", tabId: target.tabId, error: outcome.error };
    },
  };
}
