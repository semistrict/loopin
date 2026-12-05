import { base64UrlDecode, base64UrlEncode, type JwksDocument, type SealedPolicy } from "@bouncer/client";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { env } from "cloudflare:test";

const encoder = new TextEncoder();

/**
 * A stand-in Bouncer for tests: an ML-DSA-65 signing key (ID and access tokens), an ML-KEM-768
 * policy encryption key, and a `fetch` serving its JWKS plus an optional `/oauth/token` handler.
 */
export async function createTestBouncerIdentity(
  options: { onTokenRequest?: (form: URLSearchParams) => Response | Promise<Response> } = {},
) {
  const sigKeys = ml_dsa65.keygen(crypto.getRandomValues(new Uint8Array(32)));
  const kemKeys = ml_kem768.keygen();
  const suffix = crypto.randomUUID().slice(0, 8);
  const sigKid = `test-sig-${suffix}`;
  const kemKid = `test-kem-${suffix}`;
  const jwks: JwksDocument = {
    keys: [
      { kty: "AKP", alg: "ML-DSA-65", use: "sig", kid: sigKid, pub: base64UrlEncode(sigKeys.publicKey) },
      { kty: "AKP", alg: "ML-KEM-768", use: "enc", kid: kemKid, pub: base64UrlEncode(kemKeys.publicKey) },
    ],
  };

  function signJwt(header: Record<string, unknown>, payload: Record<string, unknown>): string {
    const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify({ ...header, kid: sigKid })));
    const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
    const signature = ml_dsa65.sign(encoder.encode(`${headerB64}.${payloadB64}`), sigKeys.secretKey);
    return `${headerB64}.${payloadB64}.${base64UrlEncode(signature)}`;
  }

  function signIdToken(sub: string, extraClaims: Record<string, unknown> = {}): string {
    const nowSec = Math.floor(Date.now() / 1000);
    return signJwt(
      { alg: "ML-DSA-65", typ: "JWT" },
      {
        iss: env.BOUNCER_ISSUER,
        aud: env.BOUNCER_ORIGIN,
        sub,
        role: "member",
        roles: ["member"],
        permissions: [],
        iat: nowSec,
        exp: nowSec + 3600,
        ...extraClaims,
      },
    );
  }

  function signAccessToken(sub: string, actorType: "user" | "agent" = "user"): string {
    const nowSec = Math.floor(Date.now() / 1000);
    return signJwt(
      { alg: "ML-DSA-65", typ: "at+jwt" },
      {
        iss: env.BOUNCER_ISSUER,
        aud: `${env.BOUNCER_ORIGIN}/mcp`,
        sub,
        client_id: "dcr_test_client",
        scope: "openid",
        actor_type: actorType,
        role: "member",
        roles: ["member"],
        permissions: [],
        iat: nowSec,
        exp: nowSec + 3600,
      },
    );
  }

  /** Opens a policy sealed to this Bouncer's ML-KEM-768 key (docs/app-protocol.md). */
  async function unsealPolicy(sealed: SealedPolicy, origin: string): Promise<unknown> {
    if (sealed.alg !== "ML-KEM-768+A256GCM" || sealed.kid !== kemKid) {
      throw new Error(`policy sealed to an unexpected key: ${sealed.alg} ${sealed.kid}`);
    }
    const sharedSecret = ml_kem768.decapsulate(base64UrlDecode(sealed.ek), kemKeys.secretKey);
    const ikm = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(0),
        info: encoder.encode(`bouncer-policy-v1:${origin}`),
      },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64UrlDecode(sealed.iv), additionalData: encoder.encode(origin) },
      key,
      base64UrlDecode(sealed.ct),
    );
    return JSON.parse(new TextDecoder().decode(plaintext));
  }

  const tokenRequests: URLSearchParams[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === "/.well-known/jwks.json") {
      return Response.json(jwks);
    }
    if (pathname === "/oauth/token" && options.onTokenRequest) {
      const form = new URLSearchParams(await request.text());
      tokenRequests.push(form);
      return options.onTokenRequest(form);
    }
    return new Response("Not found", { status: 404 });
  };

  return { sigKid, signIdToken, signAccessToken, unsealPolicy, tokenRequests, mockFetch };
}
