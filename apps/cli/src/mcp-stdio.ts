import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { TabCommand } from "@loopin/protocol";
import { z } from "zod";
import type { ExecuteCommandOutcome, LoopinRelayClient, TabsListOutcome } from "./client";

export function formatTabsListMarkdown(outcome: TabsListOutcome): string {
  if (outcome.tabs.length === 0) {
    if (outcome.onlinePairedBrowsers === 0) {
      return [
        "### No paired browsers connected",
        "- Open the loopin Chrome extension popup, click 'Pair CLI', and run `loopin pair <token>`.",
      ].join("\n");
    }
    return [
      "### No tabs shared",
      "- Ask the user to click the loopin extension icon on a tab and switch it on.",
    ].join("\n");
  }

  const lines: string[] = [
    `### Shared tabs (${outcome.onlinePairedBrowsers} paired browser${outcome.onlinePairedBrowsers === 1 ? "" : "s"} online · PQ E2EE)`,
  ];
  for (const tab of outcome.tabs) {
    const current = tab.shareId === outcome.currentShareId ? " (current)" : "";
    const browser = tab.browserName ? ` [${tab.browserName}]` : "";
    const grant = tab.activeTabGranted ? "" : " — paused, user click needed";
    lines.push(
      `- ${tab.index}:${current}${browser} [${tab.title ?? "Untitled"}] (${tab.url ?? "unknown"}) tab=${tab.shareId}${grant}`,
    );
  }
  return lines.join("\n");
}

export function formatCommandOutcome(
  outcome: ExecuteCommandOutcome,
  tabsOutcome?: TabsListOutcome,
): CallToolResult {
  if (!outcome.ok) {
    return {
      isError: true,
      content: [{ type: "text", text: `Error [${outcome.error.code}]: ${outcome.error.message}` }],
    };
  }

  const res = outcome.result;
  switch (res.type) {
    case "snapshot": {
      const lines: string[] = [];
      if (tabsOutcome && tabsOutcome.tabs.length > 1) {
        lines.push(formatTabsListMarkdown(tabsOutcome), "", "### Current tab");
      }
      lines.push(
        `- Page URL: ${res.url}`,
        `- Page Title: ${res.title}`,
        `- Page Snapshot`,
        "```yaml",
        res.yaml,
        "```",
      );
      if (res.note) {
        lines.push("", res.note);
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    case "screenshot":
      return {
        content: [
          {
            type: "image",
            data: res.base64,
            mimeType: res.mimeType,
          },
        ],
      };

    case "evaluate":
      return {
        content: [{ type: "text", text: `- Result: ${res.valueJson}` }],
      };

    case "navigated": {
      const lines: string[] = [];
      if (res.url) lines.push(`- Navigated to: ${res.url}`);
      lines.push(`- Note: ${res.note}`);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }
  }
}

export function createLocalE2eeMcpServer(client: LoopinRelayClient): McpServer {
  const server = new McpServer({
    name: "loopin-e2ee",
    version: "0.1.0",
  });

  const runCommand = async (command: TabCommand, tab?: string): Promise<CallToolResult> => {
    const outcome = await client.executeCommand(command, { tab });
    const tabsOutcome =
      outcome.ok && outcome.result.type === "snapshot" ? await client.listTabs() : undefined;
    return formatCommandOutcome(outcome, tabsOutcome);
  };

  server.registerTool(
    "browser_snapshot",
    {
      title: "Page snapshot",
      description:
        "Capture accessibility snapshot of a shared tab over post-quantum E2EE (defaults to the current shared tab)",
      inputSchema: {
        tab: z
          .union([z.string(), z.number()])
          .optional()
          .describe("Optional target tab share ID (e.g. k3v), index, or URL to snapshot and select"),
        onlyInteractive: z
          .boolean()
          .optional()
          .describe("Only include interactive elements like buttons, links, inputs (default: false)"),
        includePatterns: z
          .array(z.string())
          .optional()
          .describe('Only include lines matching these patterns (e.g., ["button", "link", "textbox"])'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (params) =>
      runCommand(
        {
          type: "browser_snapshot",
          onlyInteractive: params.onlyInteractive,
          includePatterns: params.includePatterns,
        },
        params.tab !== undefined ? String(params.tab) : undefined,
      ),
  );

  server.registerTool(
    "browser_click",
    {
      title: "Click",
      description: "Perform click on a web page",
      inputSchema: {
        element: z.string().describe("Human-readable element description"),
        ref: z.string().describe("Exact target element reference from the page snapshot"),
        doubleClick: z.boolean().optional().describe("Whether to double click"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (params) =>
      runCommand({
        type: "browser_click",
        element: params.element,
        ref: params.ref,
        doubleClick: params.doubleClick,
      }),
  );

  server.registerTool(
    "browser_hover",
    {
      title: "Hover mouse",
      description: "Hover over element on page",
      inputSchema: {
        element: z.string().describe("Human-readable element description"),
        ref: z.string().describe("Exact target element reference from the page snapshot"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (params) =>
      runCommand({
        type: "browser_hover",
        element: params.element,
        ref: params.ref,
      }),
  );

  server.registerTool(
    "browser_drag",
    {
      title: "Drag mouse",
      description: "Perform drag and drop between two elements",
      inputSchema: {
        startElement: z.string().describe("Human-readable source element description"),
        startRef: z.string().describe("Exact source element reference from the page snapshot"),
        endElement: z.string().describe("Human-readable target element description"),
        endRef: z.string().describe("Exact target element reference from the page snapshot"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (params) =>
      runCommand({
        type: "browser_drag",
        startElement: params.startElement,
        startRef: params.startRef,
        endElement: params.endElement,
        endRef: params.endRef,
      }),
  );

  server.registerTool(
    "browser_select_option",
    {
      title: "Select option",
      description: "Select an option in a dropdown",
      inputSchema: {
        element: z.string().describe("Human-readable element description"),
        ref: z.string().describe("Exact target element reference from the page snapshot"),
        values: z.array(z.string()).describe("Array of values to select in the dropdown"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (params) =>
      runCommand({
        type: "browser_select_option",
        element: params.element,
        ref: params.ref,
        values: params.values,
      }),
  );

  server.registerTool(
    "browser_type",
    {
      title: "Type text",
      description: "Type text into editable element",
      inputSchema: {
        element: z.string().describe("Human-readable element description"),
        ref: z.string().describe("Exact target element reference from the page snapshot"),
        text: z.string().describe("Text to type into the element"),
        submit: z.boolean().optional().describe("Whether to press Enter after typing"),
        slowly: z.boolean().optional().describe("Whether to type one character at a time"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (params) =>
      runCommand({
        type: "browser_type",
        element: params.element,
        ref: params.ref,
        text: params.text,
        submit: params.submit,
        slowly: params.slowly,
      }),
  );

  server.registerTool(
    "browser_press_key",
    {
      title: "Press a key",
      description: "Press a key on the keyboard",
      inputSchema: {
        key: z.string().describe("Name of the key to press or character to generate"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (params) => runCommand({ type: "browser_press_key", key: params.key }),
  );

  server.registerTool(
    "browser_navigate",
    {
      title: "Navigate to a URL",
      description: "Navigate the shared tab to an http(s) URL",
      inputSchema: {
        url: z.string().url().describe("The http(s) URL to navigate to"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (params) => runCommand({ type: "browser_navigate", url: params.url }),
  );

  server.registerTool(
    "browser_navigate_back",
    {
      title: "Go back",
      description: "Go back to the previous page",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () => runCommand({ type: "browser_navigate_back" }),
  );

  server.registerTool(
    "browser_navigate_forward",
    {
      title: "Go forward",
      description: "Go forward to the next page",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () => runCommand({ type: "browser_navigate_forward" }),
  );

  server.registerTool(
    "browser_take_screenshot",
    {
      title: "Take a screenshot",
      description: "Take a screenshot of the current shared tab viewport",
      inputSchema: {
        raw: z.boolean().optional().describe("Return PNG without JPEG compression"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (params) => runCommand({ type: "browser_take_screenshot", raw: params.raw }),
  );

  server.registerTool(
    "browser_wait_for",
    {
      title: "Wait for",
      description: "Wait for text to appear or disappear or a specified time to pass",
      inputSchema: {
        time: z.number().min(0).max(30).optional().describe("Time to wait in seconds"),
        text: z.string().optional().describe("Text to wait for"),
        textGone: z.string().optional().describe("Text to wait for to disappear"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (params) => {
      if (params.time === undefined && !params.text && !params.textGone) {
        return {
          isError: true,
          content: [{ type: "text", text: "Error: Either time, text, or textGone must be provided" }],
        };
      }
      return runCommand({
        type: "browser_wait_for",
        time: params.time,
        text: params.text,
        textGone: params.textGone,
      });
    },
  );

  server.registerTool(
    "browser_evaluate",
    {
      title: "Evaluate JavaScript",
      description: "Evaluate JavaScript expression on page or element via loopin's AST interpreter",
      inputSchema: {
        function: z.string().describe("() => { /* code */ } or (element) => { /* code */ }"),
        element: z.string().optional().describe("Human-readable element description"),
        ref: z.string().optional().describe("Exact target element reference from the page snapshot"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (params) =>
      runCommand({
        type: "browser_evaluate",
        function: params.function,
        element: params.element,
        ref: params.ref,
      }),
  );

  server.registerTool(
    "browser_tabs",
    {
      title: "Manage shared tabs",
      description: "List all shared browser tabs across paired browsers, or select a tab by index",
      inputSchema: {
        action: z.enum(["list", "select"]).default("list"),
        index: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (params) => {
      if (params.action === "select") {
        if (params.index === undefined) {
          return {
            isError: true,
            content: [{ type: "text", text: "Error: 'index' is required when action is 'select'" }],
          };
        }
        const selected = await client.selectTab(params.index);
        if (!selected.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: `Error: ${selected.message}` }],
          };
        }
        const snap = await client.executeCommand(
          { type: "browser_snapshot" },
          { tab: selected.tab.shareId },
        );
        if (snap.ok && snap.result.type === "snapshot") {
          return formatCommandOutcome(snap, selected.tabsOutcome);
        }
        return {
          content: [{ type: "text", text: formatTabsListMarkdown(selected.tabsOutcome) }],
        };
      }

      const listed = await client.listTabs();
      const lines = [
        `### loopin (post-quantum E2EE)`,
        `- Paired browsers online: ${listed.onlinePairedBrowsers}`,
        "",
        formatTabsListMarkdown(listed),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    },
  );

  return server;
}

export async function runStdioMcpServer(client: LoopinRelayClient): Promise<void> {
  const server = createLocalE2eeMcpServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
