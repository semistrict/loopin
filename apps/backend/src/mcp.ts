import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CommandRecord, UserStatus } from "@loopin/protocol";
import {
  type CommandOutcome,
  type SharedTabsListing,
  formatCommandOutcome,
  registerBrowserTools,
  registerSkills,
  SKILLS_INSTRUCTIONS,
} from "@loopin/mcp-tools";
import type { UserDO } from "./user-do";

function sharedTabsListing(status: UserStatus): SharedTabsListing {
  const browsers = status.extensionConnections;
  return {
    heading: `### Shared tabs (${browsers} browser${browsers === 1 ? "" : "s"} connected)`,
    whenEmpty: [
      "### No tabs shared",
      "- Ask the user to click the loopin extension icon on a tab and click 'Share this tab'.",
    ],
    tabs: status.tabs.map((tab, index) => ({
      index,
      current: tab.tabKey === status.currentTabKey,
      shareId: tab.shareId,
      title: tab.title,
      url: tab.url,
      browserName: tab.browserName,
      activeTabGranted: tab.activeTabGranted,
    })),
  };
}

function recordOutcome(record: CommandRecord): CommandOutcome {
  if (record.status === "completed" && record.result) {
    return { ok: true, result: record.result };
  }
  return {
    ok: false,
    error: {
      code: record.error?.code ?? "EXECUTION_FAILED",
      message: record.error?.message ?? "Command did not complete",
    },
  };
}

function createLoopinMcpServer(stub: DurableObjectStub<UserDO>, userSub: string): McpServer {
  const server = new McpServer({ name: "loopin", version: "0.1.0" }, { instructions: SKILLS_INSTRUCTIONS });
  registerSkills(server);

  registerBrowserTools(server, {
    tabParamDescription:
      "Optional target tab share ID (as in tab=… or a /tab/<id> link), tabKey, or URL to snapshot and select",
    async runCommand(command, tab) {
      const outcome = recordOutcome(await stub.executeCommand({ tabKey: tab, command }));
      const listing =
        outcome.ok && outcome.result.type === "snapshot"
          ? sharedTabsListing(await stub.getStatus(userSub))
          : undefined;
      return formatCommandOutcome(outcome, listing);
    },
    tabs: {
      async list() {
        const status = await stub.getStatus(userSub);
        return {
          header: ["### loopin extension", `- Connected browsers: ${status.extensionConnections}`],
          listing: sharedTabsListing(status),
        };
      },
      async select(index) {
        const selected = await stub.selectTab(userSub, index);
        if (!selected.ok) return selected;
        const snapshot = await stub.executeCommand({
          tabKey: selected.status.currentTabKey ?? undefined,
          command: { type: "browser_snapshot" },
        });
        return { ok: true, snapshot: recordOutcome(snapshot), listing: sharedTabsListing(selected.status) };
      },
    },
  });

  return server;
}

export async function handleMcpRequest(
  request: Request,
  stub: DurableObjectStub<UserDO>,
  userSub: string,
): Promise<Response> {
  const server = createLoopinMcpServer(stub, userSub);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
