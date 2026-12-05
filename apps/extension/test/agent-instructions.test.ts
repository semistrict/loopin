import { describe, expect, it } from "vitest";
import {
  AGENT_OPTIONS,
  DEFAULT_AGENT_TARGET,
  buildAgentInstructions,
  isAgentTarget,
} from "../src/agent-instructions";

describe("agent instructions", () => {
  const mcpUrl = "https://loopin.semistrict.com/mcp";

  it("defaults to CLI (npx mcporter)", () => {
    expect(DEFAULT_AGENT_TARGET).toBe("cli");
    expect(AGENT_OPTIONS[0]).toEqual({ id: "cli", label: "CLI (npx mcporter)" });
    expect(isAgentTarget("cli")).toBe(true);
    expect(isAgentTarget("unknown")).toBe(false);
  });

  it("produces a single npx mcporter snapshot command for the current tab", () => {
    expect(buildAgentInstructions("cli", mcpUrl, 42)).toBe(
      "npx -y mcporter call 'https://loopin.semistrict.com/mcp.browser_snapshot' tab=42",
    );
    expect(buildAgentInstructions("cli", mcpUrl)).toBe(
      "npx -y mcporter call 'https://loopin.semistrict.com/mcp.browser_snapshot'",
    );
  });

  it("produces a single line containing the MCP URL and tab ID for every agent target", () => {
    for (const option of AGENT_OPTIONS) {
      const text = buildAgentInstructions(option.id, mcpUrl, 99);
      expect(text).not.toContain("\n");
      expect(text).toContain(mcpUrl);
      expect(text).toContain("browser_snapshot");
      expect(text).toContain("tab=99");
    }
  });
});
