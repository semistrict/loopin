import { BouncerError } from "@bouncer/client";
import {
  formatTabShareId,
  parseTabShareId,
  type AuthSessionPayload,
  type DeviceLoginStartResponse,
} from "@loopin/protocol";
import { z } from "zod";
import {
  authenticateExtensionRequest,
  authenticateMcpRequest,
  claimsToAuthUser,
  createBouncerClient,
  mcpResourceUri,
  pollDeviceTokenOnce,
  protectedResourceMetadataUrl,
} from "./auth";
import { renderLandingHtml, renderPrivacyHtml } from "./landing";
import { handleMcpRequest } from "./mcp";
import { renderTabInstructionsMarkdown } from "./tab-instructions";

export { UserDO } from "./user-do";

/** Random per-install ID the extension sends as `?browser=` on /ws. */
const BROWSER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DevicePollBodySchema = z.object({
  deviceCode: z.string().min(1),
});

const RefreshBodySchema = z.object({
  refreshToken: z.string().min(1),
});

const LogoutBodySchema = z.object({
  refreshToken: z.string().min(1).optional(),
  idTokenHint: z.string().min(1).optional(),
});

function corsHeaders(request: Request): Headers {
  const origin = request.headers.get("Origin");
  const headers = new Headers();
  headers.set("Access-Control-Allow-Origin", origin ?? "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  headers.set(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
  );
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
  headers.set("Access-Control-Max-Age", "86400");
  headers.set("Vary", "Origin");
  return headers;
}

function jsonResponse(
  request: Request,
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = corsHeaders(request);
  headers.set("Content-Type", "application/json; charset=utf-8");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function withCors(request: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of corsHeaders(request).entries()) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function parseJsonBody<T extends z.ZodType>(
  request: Request,
  schema: T,
): Promise<{ ok: true; data: z.infer<T> } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return {
      ok: false,
      response: jsonResponse(
        request,
        { error: "invalid_json", message: "Request body must be valid JSON" },
        400,
      ),
    };
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: jsonResponse(
        request,
        {
          error: "validation_error",
          message: parsed.error.issues[0]?.message ?? "Invalid request body",
        },
        400,
      ),
    };
  }

  return { ok: true, data: parsed.data };
}

export function createAppHandler(deps: { fetchImpl?: typeof fetch } = {}): ExportedHandler<Env> {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const { pathname } = url;

      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders(request) });
      }

      if ((request.method === "GET" || request.method === "HEAD") && pathname === "/") {
        const html = renderLandingHtml(env.BOUNCER_ORIGIN);
        return new Response(request.method === "HEAD" ? null : html, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=60",
          },
        });
      }

      if ((request.method === "GET" || request.method === "HEAD") && pathname === "/privacy") {
        const html = renderPrivacyHtml(env.BOUNCER_ORIGIN);
        return new Response(request.method === "HEAD" ? null : html, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=300",
          },
        });
      }

      if ((request.method === "GET" || request.method === "HEAD") && pathname === "/support") {
        const html = renderLandingHtml(env.BOUNCER_ORIGIN);
        return new Response(request.method === "HEAD" ? null : html, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=60",
          },
        });
      }

      if ((request.method === "GET" || request.method === "HEAD") && pathname.startsWith("/tab/")) {
        const rawId = pathname.slice("/tab/".length).replace(/\/+$/, "");
        const ref = parseTabShareId(rawId);
        if (!ref) {
          return new Response("Invalid loopin tab ID.\n", {
            status: 404,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          });
        }
        const shareId = formatTabShareId(ref.browserPrefix, ref.tabId);
        const body = renderTabInstructionsMarkdown(env.BOUNCER_ORIGIN, shareId);
        return new Response(request.method === "HEAD" ? null : body, {
          status: 200,
          headers: {
            "Content-Type": "text/markdown; charset=utf-8",
            "Cache-Control": "public, max-age=60",
          },
        });
      }

      if ((request.method === "GET" || request.method === "HEAD") && pathname === "/health") {
        return jsonResponse(request, {
          ok: true,
          service: "loopin-backend",
          mcp: mcpResourceUri(env),
          bouncerIssuer: env.BOUNCER_ISSUER,
        });
      }

      // -----------------------------------------------------------------------
      // RFC 9728 OAuth Protected Resource Metadata for MCP Discovery
      // -----------------------------------------------------------------------
      if (
        request.method === "GET" &&
        (pathname === "/.well-known/oauth-protected-resource" ||
          pathname === "/.well-known/oauth-protected-resource/mcp")
      ) {
        return jsonResponse(request, {
          resource: mcpResourceUri(env),
          authorization_servers: [env.BOUNCER_ISSUER.replace(/\/+$/, "")],
          bearer_methods_supported: ["header"],
          scopes_supported: ["openid"],
          // Bouncer mints opaque access tokens by default, which this SDK version cannot verify;
          // ask it for at+jwt until loopin moves to an SDK that introspects opaque tokens.
          bouncer: { access_token_format: "jwt" },
        });
      }

      const bouncer = createBouncerClient(env, deps.fetchImpl);

      try {
        // ---------------------------------------------------------------------
        // Bouncer origin document: this origin's ML-DSA-65 public key(s) + policy
        // ---------------------------------------------------------------------
        if (
          (request.method === "GET" || request.method === "HEAD") &&
          pathname === "/.well-known/bouncer.json"
        ) {
          if (!env.BOUNCER_ORIGIN_SEED) {
            throw new Error("BOUNCER_ORIGIN_SEED secret is not set");
          }
          const doc = await bouncer.getWellKnownBouncerJson();
          const res = jsonResponse(request, doc, 200, { "Cache-Control": "public, max-age=300" });
          return request.method === "HEAD" ? new Response(null, res) : res;
        }

        // ---------------------------------------------------------------------
        // Streamable HTTP MCP Endpoint (Bouncer OAuth 2.1 ML-DSA-65 at+jwt Auth)
        // ---------------------------------------------------------------------
        if (pathname === "/mcp") {
          const auth = await authenticateMcpRequest(request, env, deps.fetchImpl);
          if (!auth.ok) {
            const metadataUrl = protectedResourceMetadataUrl(env);
            const wwwAuth =
              auth.status === 403
                ? `Bearer error="insufficient_scope", resource_metadata="${metadataUrl}"`
                : `Bearer resource_metadata="${metadataUrl}"`;
            return jsonResponse(
              request,
              { error: auth.error, message: auth.message },
              auth.status,
              { "WWW-Authenticate": wwwAuth },
            );
          }

          const stub = env.USER_DO.getByName(auth.userSub);
          const mcpResponse = await handleMcpRequest(request, stub, auth.userSub);
          return withCors(request, mcpResponse);
        }

        // ---------------------------------------------------------------------
        // Extension WebSocket Endpoint (Bouncer ID Token -> Per-User UserDO)
        // ---------------------------------------------------------------------
        if (request.method === "GET" && pathname === "/ws") {
          const auth = await authenticateExtensionRequest(request, env, bouncer);
          if (!auth.ok) {
            return jsonResponse(request, { error: auth.error, message: auth.message }, auth.status);
          }

          const stub = env.USER_DO.getByName(auth.userSub);
          const forwardHeaders = new Headers(request.headers);
          forwardHeaders.set("x-loopin-user-sub", auth.userSub);
          const browserId = url.searchParams.get("browser");
          if (browserId && BROWSER_ID_PATTERN.test(browserId)) {
            forwardHeaders.set("x-loopin-browser-id", browserId);
          } else {
            forwardHeaders.delete("x-loopin-browser-id");
          }

          return stub.fetch(
            new Request("https://user-do/ws", {
              method: "GET",
              headers: forwardHeaders,
            }),
          );
        }

        // ---------------------------------------------------------------------
        // Extension Bouncer Auth Lifecycle (RFC 8628 Device Flow + Refresh/Logout)
        // ---------------------------------------------------------------------
        if (request.method === "POST" && pathname === "/auth/device/start") {
          const device = await bouncer.startDeviceLogin({ offlineAccess: true });
          const payload: DeviceLoginStartResponse = {
            deviceCode: device.device_code,
            userCode: device.user_code,
            verificationUri: device.verification_uri,
            verificationUriComplete: device.verification_uri_complete,
            expiresIn: device.expires_in,
            interval: device.interval,
          };
          return jsonResponse(request, payload);
        }

        if (request.method === "POST" && pathname === "/auth/device/poll") {
          const body = await parseJsonBody(request, DevicePollBodySchema);
          if (!body.ok) return body.response;
          const result = await pollDeviceTokenOnce(
            bouncer,
            body.data.deviceCode,
            deps.fetchImpl ?? fetch,
          );
          return jsonResponse(request, result);
        }

        if (request.method === "POST" && pathname === "/auth/refresh") {
          const body = await parseJsonBody(request, RefreshBodySchema);
          if (!body.ok) return body.response;
          const refreshed = await bouncer.refresh({ refreshToken: body.data.refreshToken });
          const session: AuthSessionPayload = {
            idToken: refreshed.idToken,
            refreshToken: refreshed.refreshToken,
            expiresAt: refreshed.claims.exp * 1000,
            user: claimsToAuthUser(refreshed.claims),
          };
          return jsonResponse(request, { session });
        }

        if (request.method === "POST" && pathname === "/auth/logout") {
          const body = await parseJsonBody(request, LogoutBodySchema);
          if (!body.ok) return body.response;
          const logout = await bouncer.logout({
            refreshToken: body.data.refreshToken,
            idTokenHint: body.data.idTokenHint,
          });
          return jsonResponse(request, { ok: true, logoutUrl: logout.url });
        }

        return jsonResponse(request, { error: "not_found", message: "Route not found" }, 404);
      } catch (err) {
        if (err instanceof BouncerError) {
          console.error(
            JSON.stringify({
              message: "bouncer error",
              path: pathname,
              code: err.code,
              status: err.status,
              detail: err.message,
            }),
          );
          return jsonResponse(
            request,
            { error: err.code, message: err.message },
            err.status && err.status >= 400 && err.status < 600 ? err.status : 502,
          );
        }

        console.error(
          JSON.stringify({
            message: "unhandled request error",
            path: pathname,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        return jsonResponse(
          request,
          { error: "internal_error", message: "Internal server error" },
          500,
        );
      }
    },
  };
}

export default createAppHandler() satisfies ExportedHandler<Env>;
