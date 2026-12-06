import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CWS_RELEASE_HISTORY,
  DEFAULT_MIN_EXTENSION_VERSION,
  EXTENSION_ID,
  compareSemver,
  isSemverAtLeast,
  parseSemver,
} from "@loopin/protocol";
import { describe, expect, it } from "vitest";
import { classifyChromeError } from "../src/tab-actions";

interface ChromeManifest {
  manifest_version: number;
  version: string;
  key?: string;
  permissions?: string[];
  host_permissions?: string[];
  optional_host_permissions?: string[];
  background?: { service_worker?: string; type?: string };
}

/** Chrome's ID for an extension: the first 16 bytes of its public key's SHA-256, in hex over a–p. */
function chromeExtensionId(publicKeyBase64: string): string {
  const digest = createHash("sha256").update(Buffer.from(publicKeyBase64, "base64")).digest();
  return Array.from(digest.subarray(0, 16), (byte) =>
    String.fromCharCode(97 + (byte >> 4), 97 + (byte & 0xf)),
  ).join("");
}

describe("Chrome MV3 manifest constraints", () => {
  const manifestPath = resolve(import.meta.dirname, "../public/manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ChromeManifest;

  it("uses MV3 with activeTab and strictly zero host permissions", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toContain("activeTab");
    expect(manifest.permissions).toContain("scripting");
    expect(manifest.permissions).not.toContain("tabs");
    expect(manifest.permissions).not.toContain("<all_urls>");
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.optional_host_permissions).toBeUndefined();
    expect(manifest.background?.service_worker).toBe("background.js");
  });

  // With no host permissions the extension reaches /auth only through CORS, which the backend
  // answers for listed origins. Without `key` an unpacked build's ID comes from its directory.
  it("pins every build to an ID the backend's /auth routes answer", () => {
    const wrangler = readFileSync(resolve(import.meta.dirname, "../../backend/wrangler.jsonc"), "utf8");
    const allowedOrigins = /"EXTENSION_ORIGINS":\s*"([^"]*)"/.exec(wrangler)?.[1]?.split(",");
    const computedId = chromeExtensionId(manifest.key ?? "");

    expect(computedId).toBe(EXTENSION_ID);
    expect(allowedOrigins?.map((origin) => origin.trim())).toContain(
      `chrome-extension://${computedId}`,
    );
  });

  it("keeps manifest version, package.json, CWS release history, and backend ratchet aligned", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8"),
    ) as { version: string };
    const wrangler = readFileSync(resolve(import.meta.dirname, "../../backend/wrangler.jsonc"), "utf8");
    const wranglerMinVersion = /"MIN_EXTENSION_VERSION":\s*"([^"]*)"/.exec(wrangler)?.[1];

    expect(parseSemver(manifest.version)).not.toBeNull();
    expect(manifest.version).toBe(pkg.version);
    expect(wranglerMinVersion).toBe(DEFAULT_MIN_EXTENSION_VERSION);
    expect(isSemverAtLeast(manifest.version, wranglerMinVersion!)).toBe(true);

    const latestRecordedCws = CWS_RELEASE_HISTORY.at(-1)!;
    expect(compareSemver(manifest.version, latestRecordedCws.version)).toBeGreaterThanOrEqual(0);
  });
});

describe("classifyChromeError", () => {
  it("classifies missing activeTab permission errors", () => {
    const err = classifyChromeError(
      new Error("Cannot access contents of the page. Extension manifest must request permission to access the respective host."),
    );
    expect(err.code).toBe("ACTIVE_TAB_REQUIRED");
  });

  it("classifies restricted chrome:// URL errors", () => {
    const err = classifyChromeError(new Error("Cannot access a chrome:// URL"));
    expect(err.code).toBe("RESTRICTED_URL");
  });

  it("classifies missing tab errors", () => {
    const err = classifyChromeError(new Error("No tab with id: 999."));
    expect(err.code).toBe("TAB_NOT_FOUND");
  });
});
