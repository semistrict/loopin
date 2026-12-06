import { BouncerClient, type BouncerClientCache } from "@bouncer/client";

export function mcpResourceUri(env: Env): string {
  return `${env.BOUNCER_ORIGIN.replace(/\/+$/, "")}/mcp`;
}

/**
 * loopin's Bouncer client. Holding the origin key makes it the web app: `handleRequest` serves
 * `/.well-known/bouncer.json` (loopin's policy sealed to Bouncer), the MCP protected resource
 * metadata, and the extension's token-mode device login, refresh, and logout routes under
 * `/auth`. `nativeClients` lets that device login run under loopin's origin as `client_id`.
 */
export function createBouncerClient(
  env: Env,
  options: { fetch?: typeof fetch; cache?: BouncerClientCache } = {},
): BouncerClient {
  return new BouncerClient({
    issuer: env.BOUNCER_ISSUER,
    origin: env.BOUNCER_ORIGIN,
    originKey: { seed: env.BOUNCER_ORIGIN_SEED },
    name: "loopin",
    nativeClients: true,
    web: {
      deviceLogin: true,
      protectedResource: { resource: mcpResourceUri(env), scopesSupported: ["openid"] },
    },
    fetch: options.fetch,
    cache: options.cache,
  });
}
