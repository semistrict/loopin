import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  type SharedTabsListing,
  formatCommandOutcome,
  formatSharedTabs,
  registerBrowserTools,
  registerSkills,
  SKILLS_INSTRUCTIONS,
} from "@loopin/mcp-tools";
import type { LoopinRelayClient, TabsListOutcome } from "./client";

function sharedTabsListing(outcome: TabsListOutcome): SharedTabsListing {
  const browsers = outcome.onlinePairedBrowsers;
  return {
    heading: `### Shared tabs (${browsers} paired browser${browsers === 1 ? "" : "s"} online · PQ E2EE)`,
    whenEmpty:
      browsers === 0
        ? [
            "### No paired browsers connected",
            "- Open the loopin Chrome extension popup, click 'Pair CLI', and run `loopin pair <token>`.",
          ]
        : ["### No tabs shared", "- Ask the user to click the loopin extension icon on a tab and switch it on."],
    tabs: outcome.tabs.map((tab) => ({
      index: tab.index,
      current: tab.shareId === outcome.currentShareId,
      shareId: tab.shareId,
      title: tab.title,
      url: tab.url,
      browserName: tab.browserName,
      activeTabGranted: tab.activeTabGranted,
    })),
  };
}

export function formatTabsListMarkdown(outcome: TabsListOutcome): string {
  return formatSharedTabs(sharedTabsListing(outcome));
}

export function createLocalE2eeMcpServer(client: LoopinRelayClient): McpServer {
  const server = new McpServer({ name: "loopin-e2ee", version: "0.1.0" }, { instructions: SKILLS_INSTRUCTIONS });
  registerSkills(server);

  registerBrowserTools(server, {
    tabParamDescription: "Optional target tab share ID (e.g. k3v), index, or URL to snapshot and select",
    async runCommand(command, tab) {
      const outcome = await client.executeCommand(command, { tab });
      const listing =
        outcome.ok && outcome.result.type === "snapshot"
          ? sharedTabsListing(await client.listTabs())
          : undefined;
      return formatCommandOutcome(outcome, listing);
    },
    tabs: {
      async list() {
        const listed = await client.listTabs();
        return {
          header: [
            "### loopin (post-quantum E2EE)",
            `- Paired browsers online: ${listed.onlinePairedBrowsers}`,
          ],
          listing: sharedTabsListing(listed),
        };
      },
      async select(index) {
        const selected = await client.selectTab(index);
        if (!selected.ok) return selected;
        const snapshot = await client.executeCommand(
          { type: "browser_snapshot" },
          { tab: selected.tab.shareId },
        );
        return { ok: true, snapshot, listing: sharedTabsListing(selected.tabsOutcome) };
      },
    },
  });

  return server;
}

export async function runStdioMcpServer(client: LoopinRelayClient): Promise<void> {
  const server = createLocalE2eeMcpServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
