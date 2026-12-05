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

export function buildAgentInstructions(
  target: AgentTarget,
  mcpUrl: string,
  tabId?: number | null,
): string {
  const url = mcpUrl.trim();
  const hasTab = typeof tabId === "number" && Number.isInteger(tabId) && tabId > 0;
  const tabArg = hasTab ? ` tab=${tabId}` : "";
  const tabCall = hasTab ? `browser_snapshot(tab=${tabId})` : "browser_snapshot";

  switch (target) {
    case "cli":
      return `npx -y mcporter call '${url}.browser_snapshot'${tabArg}`;
    case "claude-code":
      return `claude -p "Call ${tabCall} on the loopin MCP server (${url})"`;
    case "codex":
      return `codex exec "Call ${tabCall} on the loopin MCP server (${url})"`;
    case "cursor":
      return `Call ${tabCall} on the loopin MCP server (${url}).`;
    case "mcp":
      return hasTab ? `${url} (browser_snapshot tab=${tabId})` : url;
  }
}
