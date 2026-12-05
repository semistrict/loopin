import { generateOriginKeyPair } from "@bouncer/client";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAppHandler } from "../src/index";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

const noNetwork: typeof fetch = async (input) => {
  throw new Error(`unexpected fetch: ${String(input instanceof Request ? input.url : input)}`);
};

describe("/.well-known/bouncer.json", () => {
  it("publishes this origin's ML-DSA-65 key without auth, with JSON + cache headers", async () => {
    const handler = createAppHandler({ fetchImpl: noNetwork });
    const res = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/.well-known/bouncer.json`),
      env,
      ctx,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");

    const expectedKey = (await generateOriginKeyPair({ seed: env.BOUNCER_ORIGIN_SEED })).wellKnownKey;
    const doc = (await res.json()) as Record<string, unknown> & {
      keys: Array<{ kid: string; alg: string; use: string; public_key: string }>;
    };
    expect(doc.origin).toBe(env.BOUNCER_ORIGIN);
    expect(doc.keys).toEqual([expectedKey]);
    expect(doc.keys[0]!.alg).toBe("ML-DSA-65");
    expect(doc).not.toHaveProperty("admins");
  });

  it("answers HEAD with the same headers and no body", async () => {
    const handler = createAppHandler({ fetchImpl: noNetwork });
    const res = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/.well-known/bouncer.json`, { method: "HEAD" }),
      env,
      ctx,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await res.text()).toBe("");
  });

  it("fails loudly when the origin seed secret is missing", async () => {
    const handler = createAppHandler({ fetchImpl: noNetwork });
    const res = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/.well-known/bouncer.json`),
      { ...env, BOUNCER_ORIGIN_SEED: "" },
      ctx,
    );

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal_error", message: "Internal server error" });
  });
});
