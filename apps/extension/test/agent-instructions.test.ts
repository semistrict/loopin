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

  it("generates accurate npx mcporter instructions for CLI target", () => {
    const text = buildAgentInstructions("cli", mcpUrl);
    expect(text).toContain(`npx mcporter auth ${mcpUrl}`);
    expect(text).toContain(`npx mcporter list ${mcpUrl} --schema`);
    expect(text).toContain(`npx mcporter call '${mcpUrl}.browser_tabs' action=list`);
    expect(text).toContain(`npx mcporter call '${mcpUrl}.browser_snapshot'`);
    expect(text).toContain("ACTIVE_TAB_REQUIRED");
  });

  it("includes the MCP URL and loopin guidance for every agent target", () => {
    for (const option of AGENT_OPTIONS) {
      const text = buildAgentInstructions(option.id, mcpUrl);
      expect(text).toContain(mcpUrl);
      expect(text).toContain("loopin");
      expect(text).toContain("browser_snapshot");
    }
  });
});
