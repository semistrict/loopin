import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { CommandRecord, TabCommand, UserStatus } from "@loopin/protocol";
import { z } from "zod";
import type { UserDO } from "./user-do";

function formatTabsListMarkdown(status: UserStatus): string {
  if (status.tabs.length === 0) {
    return [
      "### No tabs shared",
      "- Ask the user to click the loopin extension icon on a tab and click 'Share this tab'.",
    ].join("\n");
  }

  const lines: string[] = [
    `### Shared tabs (${status.extensionConnections} browser${status.extensionConnections === 1 ? "" : "s"} connected)`,
  ];
  for (let i = 0; i < status.tabs.length; i++) {
    const tab = status.tabs[i]!;
    const current = tab.tabKey === status.currentTabKey ? " (current)" : "";
    const browser = tab.browserName ? ` [${tab.browserName}]` : "";
    const grant = tab.activeTabGranted ? "" : " — paused, user click needed";
    lines.push(
      `- ${i}:${current}${browser} [${tab.title ?? "Untitled"}] (${tab.url ?? "unknown"}) tab=${tab.shareId}${grant}`,
    );
  }
  return lines.join("\n");
}

function formatCommandRecord(record: CommandRecord, status?: UserStatus): CallToolResult {
  if (record.status !== "completed" || !record.result) {
    const code = record.error?.code ?? "EXECUTION_FAILED";
    const msg = record.error?.message ?? "Command did not complete";
    return {
      isError: true,
      content: [{ type: "text", text: `Error [${code}]: ${msg}` }],
    };
  }

  const res = record.result;
  switch (res.type) {
    case "snapshot": {
      const lines: string[] = [];
      if (status && status.tabs.length > 1) {
        lines.push(formatTabsListMarkdown(status), "", "### Current tab");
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
      const lines = [];
      if (res.url) lines.push(`- Navigated to: ${res.url}`);
      lines.push(`- Note: ${res.note}`);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }
  }
}

function createLoopinMcpServer(
  stub: DurableObjectStub<UserDO>,
  userSub: string,
): McpServer {
  const server = new McpServer({
    name: "loopin",
    version: "0.1.0",
  });

  const runCommand = async (command: TabCommand, tabKey?: string): Promise<CallToolResult> => {
    const record = await stub.executeCommand({ tabKey, command });
    const status = record.result?.type === "snapshot" ? await stub.getStatus(userSub) : undefined;
    return formatCommandRecord(record, status);
  };

  server.registerTool(
    "browser_snapshot",
    {
      title: "Page snapshot",
      description:
        "Capture accessibility snapshot of a shared tab (defaults to the current shared tab), this is better than screenshot",
      inputSchema: {
        tab: z
          .union([z.string(), z.number()])
          .optional()
          .describe("Optional target tab share ID (as in tab=… or a /tab/<id> link), tabKey, or URL to snapshot and select"),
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
        element: z
          .string()
          .describe("Human-readable element description used to obtain permission to interact with the element"),
        ref: z.string().describe("Exact target element reference from the page snapshot"),
        doubleClick: z
          .boolean()
          .optional()
          .describe("Whether to perform a double click instead of a single click"),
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
        element: z
          .string()
          .describe("Human-readable element description used to obtain permission to interact with the element"),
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
        startElement: z
          .string()
          .describe("Human-readable source element description used to obtain permission to interact with the element"),
        startRef: z.string().describe("Exact source element reference from the page snapshot"),
        endElement: z
          .string()
          .describe("Human-readable target element description used to obtain permission to interact with the element"),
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
        element: z
          .string()
          .describe("Human-readable element description used to obtain permission to interact with the element"),
        ref: z.string().describe("Exact target element reference from the page snapshot"),
        values: z
          .array(z.string())
          .describe("Array of values to select in the dropdown. This can be a single value or multiple values."),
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
        element: z
          .string()
          .describe("Human-readable element description used to obtain permission to interact with the element"),
        ref: z.string().describe("Exact target element reference from the page snapshot"),
        text: z.string().describe("Text to type into the element"),
        submit: z
          .boolean()
          .optional()
          .describe("Whether to submit entered text (press Enter after)"),
        slowly: z
          .boolean()
          .optional()
          .describe("Whether to type one character at a time. Useful for triggering key handlers in the page."),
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
        key: z
          .string()
          .describe("Name of the key to press or a character to generate, such as `ArrowLeft` or `a`"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (params) =>
      runCommand({
        type: "browser_press_key",
        key: params.key,
      }),
  );

  server.registerTool(
    "browser_navigate",
    {
      title: "Navigate to a URL",
      description:
        "Navigate the shared tab to an http(s) URL (same-origin navigations keep activeTab access and return a fresh snapshot; cross-origin navigations revoke activeTab until the user clicks loopin once)",
      inputSchema: {
        url: z.string().url().describe("The http(s) URL to navigate to"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (params) =>
      runCommand({
        type: "browser_navigate",
        url: params.url,
      }),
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
      description:
        "Take a screenshot of the current shared tab viewport. You can't perform actions based on the screenshot, use browser_snapshot for actions.",
      inputSchema: {
        raw: z
          .boolean()
          .optional()
          .describe("Whether to return without compression (PNG format). Default is false (JPEG)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (params) =>
      runCommand({
        type: "browser_take_screenshot",
        raw: params.raw,
      }),
  );

  server.registerTool(
    "browser_wait_for",
    {
      title: "Wait for",
      description: "Wait for text to appear or disappear or a specified time to pass",
      inputSchema: {
        time: z.number().min(0).max(30).optional().describe("The time to wait in seconds"),
        text: z.string().optional().describe("The text to wait for"),
        textGone: z.string().optional().describe("The text to wait for to disappear"),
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
      description:
        "Evaluate JavaScript expression on page or element using loopin's CSP-safe JS-in-JS AST interpreter",
      inputSchema: {
        function: z
          .string()
          .describe("() => { /* code */ } or (element) => { /* code */ } when ref is provided"),
        element: z
          .string()
          .optional()
          .describe("Human-readable element description used to obtain permission to interact with the element"),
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
      description:
        "List all shared browser tabs across connected browsers, or select a tab by index as the active target",
      inputSchema: {
        action: z
          .enum(["list", "select"])
          .default("list")
          .describe("Operation to perform: 'list' shared tabs or 'select' a tab by index"),
        index: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Zero-based tab index (required for 'select')"),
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
        const selected = await stub.selectTab(userSub, params.index);
        if (!selected.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: `Error: ${selected.message}` }],
          };
        }
        const snap = await stub.executeCommand({
          tabKey: selected.status.currentTabKey ?? undefined,
          command: { type: "browser_snapshot" },
        });
        if (snap.status === "completed" && snap.result?.type === "snapshot") {
          return formatCommandRecord(snap, selected.status);
        }
        return {
          content: [{ type: "text", text: formatTabsListMarkdown(selected.status) }],
        };
      }

      const status = await stub.getStatus(userSub);
      const lines = [
        `### loopin extension`,
        `- Connected browsers: ${status.extensionConnections}`,
        "",
        formatTabsListMarkdown(status),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    },
  );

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
