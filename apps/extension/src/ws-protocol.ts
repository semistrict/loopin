import {
  EXTENSION_STORE_URL,
  ServerToExtensionMessageSchema,
  WS_CLOSE_UPGRADE_REQUIRED,
  type ServerToExtensionMessage,
} from "@loopin/protocol";
import { isDeviceSession, type ExtensionSession } from "./storage";

export interface UpgradeRequiredInfo {
  minVersion: string;
  message: string;
  upgradeUrl: string;
}

export type ParsedServerFrame =
  | { kind: "pong" }
  | { kind: "message"; message: ServerToExtensionMessage }
  | { kind: "unsupported_command"; commandId: string; errorMessage: string }
  | { kind: "ignore" };

export function buildWsUrl(
  backendUrl: string,
  session: ExtensionSession,
  browserId: string,
  extensionVersion?: string,
): string {
  const url = new URL(`${backendUrl}/ws`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (isDeviceSession(session)) {
    url.searchParams.set("access_token", session.accessToken);
  } else {
    url.searchParams.set("session_token", session.token);
  }
  url.searchParams.set("browser", browserId);
  if (extensionVersion && extensionVersion !== "0.0.0") {
    url.searchParams.set("v", extensionVersion);
  }
  return url.toString();
}

export function parseServerFrame(
  rawData: unknown,
  extensionVersion: string,
): ParsedServerFrame {
  if (typeof rawData !== "string") return { kind: "ignore" };
  if (rawData === "pong") return { kind: "pong" };

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawData);
  } catch {
    return { kind: "ignore" };
  }

  const parsed = ServerToExtensionMessageSchema.safeParse(parsedJson);
  if (parsed.success) {
    return { kind: "message", message: parsed.data };
  }

  // Forward-compat: if a newer backend dispatches a command this extension does not
  // recognize yet, return an immediate error instead of letting the caller hang until timeout.
  if (
    parsedJson &&
    typeof parsedJson === "object" &&
    (parsedJson as { type?: unknown }).type === "command:dispatch" &&
    typeof (parsedJson as { commandId?: unknown }).commandId === "string"
  ) {
    return {
      kind: "unsupported_command",
      commandId: (parsedJson as { commandId: string }).commandId,
      errorMessage: `This loopin Chrome extension (v${extensionVersion}) does not support this command. Please update the extension.`,
    };
  }

  return { kind: "ignore" };
}

export function extractUpgradeFromClose(
  code: number,
  reason: string,
): UpgradeRequiredInfo | null {
  if (code !== WS_CLOSE_UPGRADE_REQUIRED) return null;
  return {
    minVersion: "latest",
    message:
      reason || "Your loopin Chrome extension is out of date. Please update it to continue.",
    upgradeUrl: EXTENSION_STORE_URL,
  };
}
