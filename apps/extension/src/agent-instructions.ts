export type AgentTarget = "cli" | "claude-code" | "codex" | "cursor" | "mcp";

export interface AgentOption {
  id: AgentTarget;
  label: string;
}

export const DEFAULT_AGENT_TARGET: AgentTarget = "cli";

export const AGENT_OPTIONS: readonly AgentOption[] = [
  { id: "cli", label: "CLI (npx mcporter)" },
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex CLI" },
  { id: "cursor", label: "Cursor" },
  { id: "mcp", label: "Other MCP client" },
] as const;

export function isAgentTarget(value: unknown): value is AgentTarget {
  return AGENT_OPTIONS.some((opt) => opt.id === value);
}

const SHARED_USAGE_NOTES = [
  "- Call `browser_tabs` with `action: \"list\"` first to see shared tabs (and `action: \"select\"` with `index` to switch between them).",
  "- Use `browser_snapshot` before clicking or typing so you have current element `ref` IDs.",
  "- If a tab returns `ACTIVE_TAB_REQUIRED` after navigating, ask the user to click the loopin toolbar icon on that tab to resume sharing.",
].join("\n");

export function buildAgentInstructions(target: AgentTarget, mcpUrl: string): string {
  const url = mcpUrl.trim();

  switch (target) {
    case "cli":
      return [
        "You can inspect and control browser tabs I share with you through loopin's MCP server using `npx mcporter`.",
        "",
        "1. Sign in once if you are not authenticated yet:",
        `   npx mcporter auth ${url}`,
        "",
        "2. Inspect available tools and shared tabs:",
        `   npx mcporter list ${url} --schema`,
        `   npx mcporter call '${url}.browser_tabs' action=list`,
        "",
        "3. Interact with the active shared tab:",
        `   npx mcporter call '${url}.browser_snapshot'`,
        `   npx mcporter call '${url}.browser_click' ref=e12`,
        `   npx mcporter call '${url}.browser_type' ref=e12 text="hello"`,
        `   npx mcporter call '${url}.browser_take_screenshot'`,
        "",
        "Notes:",
        SHARED_USAGE_NOTES,
      ].join("\n");

    case "claude-code":
      return [
        "Connect to loopin's MCP server to inspect and control browser tabs I share with you.",
        "",
        "1. Add the MCP server (once):",
        `   claude mcp add --transport http loopin ${url}`,
        "2. Run `/mcp` in Claude Code and sign in to loopin if prompted.",
        "",
        "Notes:",
        SHARED_USAGE_NOTES,
      ].join("\n");

    case "codex":
      return [
        "Connect to loopin's MCP server to inspect and control browser tabs I share with you.",
        "",
        "1. Add and authenticate the MCP server (once):",
        `   codex mcp add loopin --url ${url}`,
        "   codex mcp login loopin",
        "",
        "Notes:",
        SHARED_USAGE_NOTES,
      ].join("\n");

    case "cursor":
      return [
        "Connect to loopin's MCP server to inspect and control browser tabs I share with you.",
        "",
        "1. Add this to `.cursor/mcp.json` (or Cursor Settings → MCP):",
        "```json",
        JSON.stringify(
          {
            mcpServers: {
              loopin: {
                url,
              },
            },
          },
          null,
          2,
        ),
        "```",
        "2. Complete the OAuth sign-in prompt when Cursor connects to loopin.",
        "",
        "Notes:",
        SHARED_USAGE_NOTES,
      ].join("\n");

    case "mcp":
      return [
        "Connect to loopin's Streamable HTTP MCP server to inspect and control browser tabs I share with you.",
        "",
        `- MCP Server URL: ${url}`,
        "- Auth: OAuth 2.1 (auto-discovered via RFC 9728 Protected Resource Metadata)",
        "",
        "Notes:",
        SHARED_USAGE_NOTES,
      ].join("\n");
  }
}
