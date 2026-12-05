import {
  base64UrlDecode,
  CLIENT_ASSERTION_TYPE,
  decodeBase64UrlJson,
  generateOriginKeyPair,
  type BouncerWellKnownDocument,
} from "@bouncer/client";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAppHandler } from "../src/index";
import { createTestBouncerIdentity } from "./bouncer-identity";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

function oauthError(error: string, status = 400): Response {
  return Response.json({ error, error_description: `test ${error}` }, { status });
}

function tokenResponse(idToken: string, refreshToken: string): Response {
  return Response.json({
    access_token: "at_test",
    token_type: "Bearer",
    expires_in: 3600,
    scope: "openid offline_access",
    id_token: idToken,
    refresh_token: refreshToken,
  });
}

function postJson(path: string, body: unknown): Request<unknown, IncomingRequestCfProperties> {
  return new Request(`${env.BOUNCER_ORIGIN}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as Request<unknown, IncomingRequestCfProperties>;
}

describe("/.well-known/bouncer.json", () => {
  it("publishes loopin's ML-DSA-65 key and its policy sealed to Bouncer, without auth", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const res = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/.well-known/bouncer.json`),
      env,
      ctx,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");

    const doc = (await res.json()) as BouncerWellKnownDocument;
    expect(Object.keys(doc).sort()).toEqual(["keys", "origin", "policy"]);
    expect(doc.origin).toBe(env.BOUNCER_ORIGIN);
    const expectedKey = (await generateOriginKeyPair({ seed: env.BOUNCER_ORIGIN_SEED })).wellKnownKey;
    expect(doc.keys).toEqual([expectedKey]);
    expect(doc.keys[0]!.alg).toBe("ML-DSA-65");
    expect(await bouncer.unsealPolicy(doc.policy!, env.BOUNCER_ORIGIN)).toEqual({
      v: 1,
      name: "loopin",
      native_clients: true,
    });
  });

  it("answers HEAD with the same headers and no body", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const res = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/.well-known/bouncer.json`, { method: "HEAD" }),
      env,
      ctx,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await res.text()).toBe("");
  });

  it("fails every request when the origin seed secret is missing", async () => {
    const bouncer = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const brokenEnv = { ...env, BOUNCER_ORIGIN_SEED: "" };

    for (const path of ["/.well-known/bouncer.json", "/health"]) {
      const res = await handler.fetch!(new Request(`${env.BOUNCER_ORIGIN}${path}`), brokenEnv, ctx);
      expect(res.status).toBe(500);
    }
  });
});

describe("extension auth against Bouncer's token endpoint", () => {
  it("polls the device grant as loopin's native client: no client assertion", async () => {
    const replies = ["authorization_pending", "slow_down", "approved"];
    const bouncer = await createTestBouncerIdentity({
      onTokenRequest: () => {
        const reply = replies.shift();
        return reply === "approved"
          ? tokenResponse(bouncer.signIdToken("usr_device"), "rt_device")
          : oauthError(reply!);
      },
    });
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const poll = () => handler.fetch!(postJson("/auth/device/poll", { deviceCode: "dc_test" }), env, ctx);

    expect(await (await poll()).json()).toEqual({ status: "pending", interval: 5 });
    expect(await (await poll()).json()).toEqual({ status: "slow_down", interval: 10 });
    const done = (await (await poll()).json()) as { status: string; session: Record<string, unknown> };
    expect(done.status).toBe("complete");
    expect(done.session).toMatchObject({
      idToken: expect.any(String),
      refreshToken: "rt_device",
      user: { sub: "usr_device", role: "member", roles: ["member"], permissions: [], isAdmin: false },
    });

    expect(bouncer.tokenRequests).toHaveLength(3);
    for (const form of bouncer.tokenRequests) {
      expect(Object.fromEntries(form)).toEqual({
        grant_type: DEVICE_GRANT,
        device_code: "dc_test",
        client_id: env.BOUNCER_ORIGIN,
      });
    }
  });

  it("refreshes with a client assertion signed by the published origin key", async () => {
    const bouncer = await createTestBouncerIdentity({
      onTokenRequest: () => tokenResponse(bouncer.signIdToken("usr_refresh"), "rt_rotated"),
    });
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    const res = await handler.fetch!(postJson("/auth/refresh", { refreshToken: "rt_old" }), env, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      session: { refreshToken: "rt_rotated", user: { sub: "usr_refresh" } },
    });

    expect(bouncer.tokenRequests).toHaveLength(1);
    const form = bouncer.tokenRequests[0]!;
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("rt_old");
    expect(form.get("client_id")).toBe(env.BOUNCER_ORIGIN);
    expect(form.get("client_assertion_type")).toBe(CLIENT_ASSERTION_TYPE);

    const assertion = form.get("client_assertion")!;
    const [headerB64, payloadB64, signatureB64] = assertion.split(".");
    const originKey = await generateOriginKeyPair({ seed: env.BOUNCER_ORIGIN_SEED });
    expect(decodeBase64UrlJson(headerB64!)).toEqual({ alg: "ML-DSA-65", typ: "JWT", kid: originKey.kid });
    expect(decodeBase64UrlJson(payloadB64!)).toMatchObject({
      iss: env.BOUNCER_ORIGIN,
      sub: env.BOUNCER_ORIGIN,
      aud: `${env.BOUNCER_ISSUER}/oauth/token`,
    });
    expect(
      ml_dsa65.verify(
        base64UrlDecode(signatureB64!),
        new TextEncoder().encode(`${headerB64}.${payloadB64}`),
        base64UrlDecode(originKey.publicKey),
      ),
    ).toBe(true);
  });

  it("takes isAdmin from app_role, never from an org-scoped role", async () => {
    // An app admin acting as an org member, then an org admin who is only an app member.
    const roleClaims: Record<string, unknown>[] = [
      { role: "member", roles: ["member"], app_role: "admin" },
      { role: "admin", roles: ["admin"], app_role: "member", org_id: "org_test" },
    ];
    const bouncer = await createTestBouncerIdentity({
      onTokenRequest: () => tokenResponse(bouncer.signIdToken("usr_roles", roleClaims.shift()!), "rt_next"),
    });
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });
    const refreshUser = async () => {
      const res = await handler.fetch!(postJson("/auth/refresh", { refreshToken: "rt_roles" }), env, ctx);
      return ((await res.json()) as { session: { user: unknown } }).session.user;
    };

    expect(await refreshUser()).toEqual({
      sub: "usr_roles",
      role: "member",
      roles: ["member"],
      permissions: [],
      isAdmin: true,
    });
    expect(await refreshUser()).toEqual({
      sub: "usr_roles",
      role: "admin",
      roles: ["admin"],
      permissions: [],
      isAdmin: false,
    });
  });

  it("passes Bouncer's invalid_grant through as a 400 so the extension signs in again", async () => {
    const bouncer = await createTestBouncerIdentity({
      onTokenRequest: () => oauthError("invalid_grant"),
    });
    const handler = createAppHandler({ fetchImpl: bouncer.mockFetch });

    const res = await handler.fetch!(postJson("/auth/refresh", { refreshToken: "rt_pre_cutover" }), env, ctx);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_grant", message: "test invalid_grant" });
  });
});
