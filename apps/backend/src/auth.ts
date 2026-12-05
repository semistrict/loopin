import {
  BouncerClient,
  BouncerError,
  verifyAccessToken,
  type BouncerAccessTokenClaims,
  type BouncerIdTokenClaims,
} from "@bouncer/client";
import type { AuthSessionPayload, AuthUser, DeviceLoginPollResponse } from "@loopin/protocol";

export function createBouncerClient(env: Env, fetchImpl?: typeof fetch): BouncerClient {
  return new BouncerClient({
    issuer: env.BOUNCER_ISSUER,
    origin: env.BOUNCER_ORIGIN,
    offlineAccess: true,
    originKey: { seed: env.BOUNCER_ORIGIN_SEED },
    fetch: fetchImpl,
  });
}

export function claimsToAuthUser(claims: BouncerIdTokenClaims): AuthUser {
  const roles =
    Array.isArray(claims.roles) && claims.roles.length > 0
      ? claims.roles.map(String)
      : [claims.role || "member"];
  const permissions = Array.isArray(claims.permissions) ? claims.permissions.map(String) : [];
  const role = claims.role || roles[0] || "member";
  return {
    sub: claims.sub,
    role,
    roles,
    permissions,
    isAdmin: role === "admin" || roles.includes("admin"),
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
  env: Env,
  bouncer?: BouncerClient,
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

  const client = bouncer ?? createBouncerClient(env);
  try {
    const claims = await client.verifyIdToken(token);
    return {
      ok: true,
      userSub: claims.sub,
      user: claimsToAuthUser(claims),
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
  fetchImpl?: typeof fetch,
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

  const origin = env.BOUNCER_ORIGIN.replace(/\/+$/, "");
  const resource = mcpResourceUri(env);

  try {
    const claims = await verifyAccessToken(token, {
      issuer: env.BOUNCER_ISSUER,
      resource: [resource, origin],
      fetch: fetchImpl,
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

export async function pollDeviceTokenOnce(
  bouncer: BouncerClient,
  deviceCode: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DeviceLoginPollResponse> {
  const body = new URLSearchParams();
  body.set("grant_type", "urn:ietf:params:oauth:grant-type:device_code");
  body.set("device_code", deviceCode);
  body.set("client_id", bouncer.clientId);

  const res = await fetchImpl(`${bouncer.issuer}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;

  if (!res.ok) {
    const errorCode = typeof data.error === "string" ? data.error : "token_exchange_failed";
    if (errorCode === "authorization_pending") {
      return { status: "pending" };
    }
    if (errorCode === "slow_down") {
      return { status: "slow_down" };
    }
    throw new BouncerError(
      errorCode,
      typeof data.error_description === "string"
        ? data.error_description
        : `Device login poll failed (${res.status})`,
      res.status,
      data,
    );
  }

  if (typeof data.id_token !== "string" || !data.id_token) {
    throw new BouncerError("invalid_token", "Bouncer token response did not include an id_token");
  }

  const configId = await bouncer.getConfigId();
  const claims = await bouncer.verifyIdToken(data.id_token, {
    expectedConfigId: configId,
  });

  const session: AuthSessionPayload = {
    idToken: data.id_token,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
    expiresAt: claims.exp * 1000,
    user: claimsToAuthUser(claims),
  };

  return {
    status: "complete",
    session,
  };
}
