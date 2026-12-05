import { generateTabShareId } from "@loopin/protocol";
import { describe, expect, it } from "vitest";
import { buildTabShareMessage } from "../src/agent-instructions";

describe("agent instructions", () => {
  it("formats the shared tab message with the base32 UUIDv7 URL", () => {
    const shareId = generateTabShareId();
    expect(buildTabShareMessage("https://loopin.semistrict.com/", shareId)).toBe(
      `User has shared tab https://loopin.semistrict.com/tab/${shareId}`,
    );
  });
});
