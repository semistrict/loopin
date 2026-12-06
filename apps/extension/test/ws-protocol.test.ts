import { EXTENSION_STORE_URL, WS_CLOSE_UPGRADE_REQUIRED } from "@loopin/protocol";
import { describe, expect, it } from "vitest";
import { buildWsUrl, extractUpgradeFromClose, parseServerFrame } from "../src/ws-protocol";

describe("extension WebSocket version reporting, upgrade_required, and forward-compat", () => {
  it("appends ?v=<version> alongside browser and access_token or legacy session_token", () => {
    const deviceUrl = new URL(
      buildWsUrl(
        "https://loopin.semistrict.com",
        {
          kind: "device",
          accessToken: "bat_123",
          refreshToken: "brt_123",
          expiresAt: Date.now() + 60_000,
          deviceCert: "cert",
          deviceId: "dev_1",
          deviceCertExp: 9999999999,
          fingerprint: "fp",
          user: {
            sub: "u1",
            role: "member",
            roles: ["member"],
            permissions: [],
            appRole: "member",
            isAdmin: false,
            waitlisted: false,
          },
        },
        "11111111-1111-4111-8111-111111111111",
        "0.7.0",
      ),
    );
    expect(deviceUrl.protocol).toBe("wss:");
    expect(deviceUrl.searchParams.get("access_token")).toBe("bat_123");
    expect(deviceUrl.searchParams.get("browser")).toBe("11111111-1111-4111-8111-111111111111");
    expect(deviceUrl.searchParams.get("v")).toBe("0.7.0");

    const legacyUrl = new URL(
      buildWsUrl(
        "https://loopin.semistrict.com",
        {
          token: "bws1.legacy",
          refreshAt: 9999999999,
          user: {
            sub: "u1",
            role: "member",
            roles: ["member"],
            permissions: [],
            appRole: "member",
            isAdmin: false,
            waitlisted: false,
          },
        },
        "22222222-2222-4222-8222-222222222222",
        "0.7.0",
      ),
    );
    expect(legacyUrl.searchParams.get("session_token")).toBe("bws1.legacy");
    expect(legacyUrl.searchParams.get("v")).toBe("0.7.0");
  });

  it("parses upgrade_required messages and WS close code 4426", () => {
    const frame = parseServerFrame(
      JSON.stringify({
        type: "upgrade_required",
        minVersion: "0.8.0",
        currentVersion: "0.7.0",
        message: "Update required",
        upgradeUrl: EXTENSION_STORE_URL,
      }),
      "0.7.0",
    );
    expect(frame).toEqual({
      kind: "message",
      message: {
        type: "upgrade_required",
        minVersion: "0.8.0",
        currentVersion: "0.7.0",
        message: "Update required",
        upgradeUrl: EXTENSION_STORE_URL,
      },
    });

    expect(extractUpgradeFromClose(WS_CLOSE_UPGRADE_REQUIRED, "Update to v0.8.0+")).toEqual({
      minVersion: "latest",
      message: "Update to v0.8.0+",
      upgradeUrl: EXTENSION_STORE_URL,
    });
    expect(extractUpgradeFromClose(1006, "")).toBeNull();
  });

  it("turns unknown future command:dispatch frames into immediate unsupported_command errors instead of dropping them", () => {
    const frame = parseServerFrame(
      JSON.stringify({
        type: "command:dispatch",
        commandId: "cmd_future_1",
        tabId: 42,
        command: { type: "browser_future_command_v9", extra: true },
      }),
      "0.7.0",
    );
    expect(frame.kind).toBe("unsupported_command");
    if (frame.kind === "unsupported_command") {
      expect(frame.commandId).toBe("cmd_future_1");
      expect(frame.errorMessage).toContain("v0.7.0");
    }
  });
});
