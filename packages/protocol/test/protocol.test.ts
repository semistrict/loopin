import { describe, expect, it } from "vitest";
import {
  ExtensionToServerMessageSchema,
  TabCommandSchema,
} from "../src/index";

describe("@loopin/protocol", () => {
  it("accepts valid Playwright-MCP tab commands", () => {
    expect(TabCommandSchema.parse({ type: "browser_snapshot", onlyInteractive: true })).toEqual({
      type: "browser_snapshot",
      onlyInteractive: true,
    });
    expect(
      TabCommandSchema.parse({ type: "browser_click", element: "Sign in button", ref: "e1" }),
    ).toEqual({
      type: "browser_click",
      element: "Sign in button",
      ref: "e1",
    });
    expect(
      TabCommandSchema.parse({ type: "browser_evaluate", function: "() => document.title" }),
    ).toEqual({
      type: "browser_evaluate",
      function: "() => document.title",
    });
    expect(
      TabCommandSchema.parse({ type: "browser_navigate", url: "https://example.com/docs" }),
    ).toEqual({
      type: "browser_navigate",
      url: "https://example.com/docs",
    });
  });

  it("rejects invalid commands and non-http navigate URLs", () => {
    expect(TabCommandSchema.safeParse({ type: "browser_wait_for" }).success).toBe(false);
    expect(
      TabCommandSchema.safeParse({ type: "browser_navigate", url: "javascript:alert(1)" }).success,
    ).toBe(false);
    expect(
      TabCommandSchema.safeParse({ type: "browser_navigate", url: "chrome://extensions" }).success,
    ).toBe(false);
  });

  it("validates extension-to-server WebSocket envelopes", () => {
    const parsed = ExtensionToServerMessageSchema.parse({
      type: "tab:attached",
      tab: {
        tabId: 42,
        url: "https://example.com",
        title: "Example",
        activeTabGranted: true,
      },
    });
    expect(parsed.type).toBe("tab:attached");
  });
});
