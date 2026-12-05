import {
  BouncerClient,
  BouncerError,
  claimsToUser,
  type BouncerAccessTokenClaims,
  type BouncerAuthResult,
  type BouncerUser,
} from "@bouncer/client";
import type { AuthSessionPayload, AuthUser, DeviceLoginPollResponse } from "@loopin/protocol";

/**
 * The web app client: it holds loopin's origin key, so it serves `/.well-known/bouncer.json`
 * with loopin's policy sealed to Bouncer and signs a client assertion on every token request.
 * `nativeClients` allows the extension's device login under loopin's origin as `client_id`.
 */
export function createBouncerClient(env: Env, fetchImpl?: typeof fetch): BouncerClient {
  return new BouncerClient({
    issuer: env.BOUNCER_ISSUER,
    origin: env.BOUNCER_ORIGIN,
    originKey: { seed: env.BOUNCER_ORIGIN_SEED },
    name: "loopin",
    nativeClients: true,
    offlineAccess: true,
    fetch: fetchImpl,
  });
}

export function toAuthUser(user: BouncerUser): AuthUser {
  const { sub, role, roles, permissions, isAdmin } = user;
  return { sub, role, roles, permissions, isAdmin };
}

export function authResultToSession(result: BouncerAuthResult): AuthSessionPayload {
  return {
    idToken: result.idToken,
    refreshToken: result.refreshToken,
    expiresAt: result.claims.exp * 1000,
    user: toAuthUser(result.user),
  };
}

export function extractBearerToken(request: Request, allowQueryToken: boolean): string | null {
  const authHeader = request.headers.get("Authorization");
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  if (allowQueryToken) {
    const url = new URL(request.url);
    const token = url.searchParams.get("token");
    if (token && token.trim().length > 0) {
      return token.trim();
    }
  }
  return null;
}

export type ExtensionAuthOutcome =
  | { ok: true; userSub: string; user: AuthUser }
  | { ok: false; status: number; error: string; message: string };

export async function authenticateExtensionRequest(
  request: Request,
  bouncer: BouncerClient,
): Promise<ExtensionAuthOutcome> {
  const token = extractBearerToken(request, true);
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: "missing_token",
      message: "Missing Bouncer ID token",
    };
  }

  try {
    const claims = await bouncer.verifyIdToken(token);
    return {
      ok: true,
      userSub: claims.sub,
      user: toAuthUser(claimsToUser(claims)),
    };
  } catch (err) {
    return {
      ok: false,
      status: 401,
      error: err instanceof BouncerError ? err.code : "invalid_token",
      message: err instanceof BouncerError ? err.message : "Invalid Bouncer ID token",
    };
  }
}

export type McpAuthOutcome =
  | { ok: true; userSub: string; claims: BouncerAccessTokenClaims }
  | { ok: false; status: number; error: string; message: string };

export function mcpResourceUri(env: Env): string {
  const origin = env.BOUNCER_ORIGIN.replace(/\/+$/, "");
  return `${origin}/mcp`;
}

export function protectedResourceMetadataUrl(env: Env): string {
  const origin = env.BOUNCER_ORIGIN.replace(/\/+$/, "");
  return `${origin}/.well-known/oauth-protected-resource`;
}

export async function authenticateMcpRequest(
  request: Request,
  env: Env,
  bouncer: BouncerClient,
): Promise<McpAuthOutcome> {
  const token = extractBearerToken(request, false);
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: "missing_token",
      message: "Missing Authorization Bearer access token",
    };
  }

  try {
    const claims = await bouncer.verifyAccessToken(token, {
      resource: [mcpResourceUri(env), bouncer.origin],
    });
    return {
      ok: true,
      userSub: claims.sub,
      claims,
    };
  } catch (err) {
    if (err instanceof BouncerError) {
      const status = err.code === "insufficient_scope" ? 403 : 401;
      return {
        ok: false,
        status,
        error: err.code,
        message: err.message,
      };
    }
    return {
      ok: false,
      status: 401,
      error: "invalid_token",
      message: "Failed to verify Bouncer OAuth access token",
    };
  }
}

/** The poll interval we hand the SDK; it answers Bouncer's `slow_down` with a longer one. */
const DEVICE_POLL_INTERVAL_SEC = 5;

/**
 * Polls Bouncer once for the extension's device login. The device grant belongs to a native
 * client of loopin's origin, so the SDK sends no client assertion; it verifies the ID token.
 */
export async function pollDeviceLogin(
  bouncer: BouncerClient,
  deviceCode: string,
): Promise<DeviceLoginPollResponse> {
  const poll = await bouncer.pollDeviceLoginOnce({
    deviceCode,
    intervalSec: DEVICE_POLL_INTERVAL_SEC,
  });
  if (poll.status === "approved") {
    return { status: "complete", session: authResultToSession(poll.result) };
  }
  return poll.intervalSec > DEVICE_POLL_INTERVAL_SEC
    ? { status: "slow_down", interval: poll.intervalSec }
    : { status: "pending", interval: poll.intervalSec };
}
