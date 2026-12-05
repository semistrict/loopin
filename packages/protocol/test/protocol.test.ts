import { describe, expect, it } from "vitest";
import {
  ExtensionToServerMessageSchema,
  TabCommandSchema,
  decodeCrockfordBase32,
  generateTabShareId,
  isValidTabShareId,
  normalizeTabShareId,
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

  it("generates and validates 26-char Crockford base32 UUIDv7 share IDs", () => {
    const older = generateTabShareId(1_700_000_000_000);
    const newer = generateTabShareId(1_700_000_001_000);

    expect(older).toMatch(/^[0-7][0-9a-hjkmnp-tv-z]{25}$/);
    expect(newer).toMatch(/^[0-7][0-9a-hjkmnp-tv-z]{25}$/);
    expect(older < newer).toBe(true);

    expect(isValidTabShareId(older)).toBe(true);
    expect(normalizeTabShareId(older.toUpperCase())).toBe(older);

    const bytes = decodeCrockfordBase32(older);
    expect(bytes).not.toBeNull();
    expect(bytes!.length).toBe(16);
    expect(bytes![6]! >> 4).toBe(7);
    expect(bytes![8]! & 0xc0).toBe(0x80);

    expect(isValidTabShareId("not-valid")).toBe(false);
    expect(isValidTabShareId("00000000000000000000000000")).toBe(false);
  });
});
