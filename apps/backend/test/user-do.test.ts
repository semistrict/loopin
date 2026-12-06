import { base64UrlEncode, type JwksDocument } from "@bouncer/client";
import { formatTabShareId } from "@loopin/protocol";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAppHandler } from "../src/index";

const encoder = new TextEncoder();

async function createTestBouncerIdentity() {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const keyPair = ml_dsa65.keygen(seed);
  const kid = `test-kid-${crypto.randomUUID().slice(0, 8)}`;
  const jwks: JwksDocument = {
    keys: [
      {
        kty: "AKP",
        alg: "ML-DSA-65",
        use: "sig",
        kid,
        pub: base64UrlEncode(keyPair.publicKey),
      },
    ],
  };

  async function signJwt(
    header: Record<string, unknown>,
    payload: Record<string, unknown>,
  ): Promise<string> {
    const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify(header)));
    const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
    const signature = ml_dsa65.sign(
      encoder.encode(`${headerB64}.${payloadB64}`),
      keyPair.secretKey,
    );
    return `${headerB64}.${payloadB64}.${base64UrlEncode(signature)}`;
  }

  async function signIdToken(sub: string): Promise<string> {
    const nowSec = Math.floor(Date.now() / 1000);
    return signJwt(
      { alg: "ML-DSA-65", kid },
      {
        iss: env.BOUNCER_ISSUER,
        aud: env.BOUNCER_ORIGIN,
        sub,
        role: "member",
        roles: ["member"],
        permissions: [],
        iat: nowSec,
        exp: nowSec + 3600,
      },
    );
  }

  async function signAccessToken(sub: string, actorType: "user" | "agent" = "user"): Promise<string> {
    const nowSec = Math.floor(Date.now() / 1000);
    return signJwt(
      { alg: "ML-DSA-65", typ: "at+jwt", kid },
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

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/.well-known/jwks.json")) {
      return Response.json(jwks);
    }
    return new Response("Not found", { status: 404 });
  };

  return { signIdToken, signAccessToken, mockFetch };
}

function mcpPost(token: string | null, body: unknown): Request<unknown, IncomingRequestCfProperties> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request("http://127.0.0.1:8787/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }) as Request<unknown, IncomingRequestCfProperties>;
}

describe("loopin MCP server & per-user UserDO", () => {
  it("serves RFC 9728 metadata, rejects unauthenticated MCP calls, and removes REST endpoints", async () => {
    const { mockFetch } = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: mockFetch });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    const homeRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/`),
      env,
      ctx,
    );
    expect(homeRes.status).toBe(200);
    expect(homeRes.headers.get("Content-Type")).toContain("text/html");
    expect(await homeRes.text()).toContain(`${env.BOUNCER_ORIGIN}/mcp`);

    const metaRes = await handler.fetch!(
      new Request(`${env.BOUNCER_ORIGIN}/.well-known/oauth-protected-resource`),
      env,
      ctx,
    );
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as { resource: string; authorization_servers: string[] };
    expect(meta.resource).toBe(`${env.BOUNCER_ORIGIN}/mcp`);
    expect(meta.authorization_servers).toEqual(["https://bouncer.semistrict.com"]);

    // Both RFC 9728 paths ask Bouncer for at+jwt access tokens, the only kind this SDK verifies.
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await handler.fetch!(new Request(`${env.BOUNCER_ORIGIN}${path}`), env, ctx);
      expect(await res.json()).toEqual({
        resource: `${env.BOUNCER_ORIGIN}/mcp`,
        authorization_servers: ["https://bouncer.semistrict.com"],
        bearer_methods_supported: ["header"],
        scopes_supported: ["openid"],
        bouncer: { access_token_format: "jwt" },
      });
    }

    // Unauthenticated /mcp returns 401 + RFC 9728 WWW-Authenticate
    const unauthRes = await handler.fetch!(
      mcpPost(null, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
      env,
      ctx,
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${env.BOUNCER_ORIGIN}/.well-known/oauth-protected-resource"`,
    );

    // REST endpoints are removed
    for (const path of ["/api/commands", "/api/status", "/api/tokens", "/api/tabs"]) {
      const res = await handler.fetch!(new Request(`http://127.0.0.1:8787${path}`), env, ctx);
      expect(res.status).toBe(404);
    }
  });

  it("exposes Playwright-MCP tools over /mcp, isolates per-user DOs, and relays to extension WS", async () => {
    const { signIdToken, signAccessToken, mockFetch } = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: mockFetch });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    const aliceIdToken = await signIdToken("usr_alice_mcp");
    const aliceAccessToken = await signAccessToken("usr_alice_mcp");
    const bobAccessToken = await signAccessToken("usr_bob_mcp");

    // 1. Verify tools/list advertises Playwright-MCP tools
    const listRes = await handler.fetch!(
      mcpPost(aliceAccessToken, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
      env,
      ctx,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    const toolNames = listJson.result.tools.map((t) => t.name);
    expect(toolNames).toContain("browser_snapshot");
    expect(toolNames).toContain("browser_click");
    expect(toolNames).toContain("browser_type");
    expect(toolNames).toContain("browser_take_screenshot");
    expect(toolNames).toContain("browser_evaluate");
    expect(toolNames).toContain("browser_tabs");

    // 2. Connect Alice's Chrome extension over /ws
    const wsRes = await handler.fetch!(
      new Request(`http://127.0.0.1:8787/ws?token=${encodeURIComponent(aliceIdToken)}`, {
        headers: { Upgrade: "websocket" },
      }),
      env,
      ctx,
    );
    expect(wsRes.status).toBe(101);
    const extSocket = wsRes.webSocket!;
    extSocket.accept();

    extSocket.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      const msg = JSON.parse(event.data) as {
        type: string;
        commandId?: string;
        command?: { type: string };
      };
      if (msg.type === "command:dispatch" && msg.commandId) {
        if (msg.command?.type === "browser_snapshot") {
          extSocket.send(
            JSON.stringify({
              type: "command:response",
              commandId: msg.commandId,
              ok: true,
              result: {
                type: "snapshot",
                url: "https://example.com/",
                title: "Example Domain",
                yaml: '- heading "Example Domain" [level=1 ref=e1]\n- link "More information..." [ref=e2]',
              },
            }),
          );
        } else if (msg.command?.type === "browser_evaluate") {
          extSocket.send(
            JSON.stringify({
              type: "command:response",
              commandId: msg.commandId,
              ok: true,
              result: {
                type: "evaluate",
                valueJson: '"Example Domain"',
              },
            }),
          );
        } else if (msg.command?.type === "browser_take_screenshot") {
          extSocket.send(
            JSON.stringify({
              type: "command:response",
              commandId: msg.commandId,
              ok: true,
              result: {
                type: "screenshot",
                mimeType: "image/jpeg",
                base64: "AQID",
              },
            }),
          );
        }
      }
    });

    extSocket.send(
      JSON.stringify({
        type: "tab:attached",
        tab: {
          tabId: 101,
          windowId: 1,
          url: "https://example.com/",
          title: "Example Domain",
          activeTabGranted: true,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    // 3. Alice calls browser_snapshot via MCP
    const snapRes = await handler.fetch!(
      mcpPost(aliceAccessToken, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "browser_snapshot", arguments: {} },
      }),
      env,
      ctx,
    );
    expect(snapRes.status).toBe(200);
    const snapJson = (await snapRes.json()) as {
      result: { content: Array<{ type: string; text: string }>; isError?: boolean };
    };
    expect(snapJson.result.isError).not.toBe(true);
    expect(snapJson.result.content[0]?.text).toContain("- Page URL: https://example.com/");
    expect(snapJson.result.content[0]?.text).toContain('heading "Example Domain" [level=1 ref=e1]');

    // 4. Alice calls browser_evaluate & browser_take_screenshot via MCP
    const evalRes = await handler.fetch!(
      mcpPost(aliceAccessToken, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "browser_evaluate",
          arguments: { function: "() => document.title" },
        },
      }),
      env,
      ctx,
    );
    const evalJson = (await evalRes.json()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    expect(evalJson.result.content[0]?.text).toBe('- Result: "Example Domain"');

    const shotRes = await handler.fetch!(
      mcpPost(aliceAccessToken, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "browser_take_screenshot", arguments: {} },
      }),
      env,
      ctx,
    );
    const shotJson = (await shotRes.json()) as {
      result: { content: Array<{ type: string; data: string; mimeType: string }> };
    };
    expect(shotJson.result.content[0]).toEqual({
      type: "image",
      data: "AQID",
      mimeType: "image/jpeg",
    });

    // 5. Bob's per-user DO is completely isolated (sees no connected extension)
    const bobRes = await handler.fetch!(
      mcpPost(bobAccessToken, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "browser_snapshot", arguments: {} },
      }),
      env,
      ctx,
    );
    const bobJson = (await bobRes.json()) as {
      result: { isError: boolean; content: Array<{ type: string; text: string }> };
    };
    expect(bobJson.result.isError).toBe(true);
    expect(bobJson.result.content[0]?.text).toContain("EXTENSION_OFFLINE");

    // 6. Revoking activeTab causes subsequent MCP click to report ACTIVE_TAB_REQUIRED
    extSocket.send(
      JSON.stringify({
        type: "tab:grant_revoked",
        tabId: 101,
        reason: "tab_navigated",
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    const blockedRes = await handler.fetch!(
      mcpPost(aliceAccessToken, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "browser_click",
          arguments: { element: "More information link", ref: "e2" },
        },
      }),
      env,
      ctx,
    );
    const blockedJson = (await blockedRes.json()) as {
      result: { isError: boolean; content: Array<{ type: string; text: string }> };
    };
    expect(blockedJson.result.isError).toBe(true);
    expect(blockedJson.result.content[0]?.text).toContain("ACTIVE_TAB_REQUIRED");

    extSocket.close(1000, "done");
  });

  it("supports multiple shared tabs across multiple browsers even with colliding numeric tabIds", async () => {
    const { signIdToken, signAccessToken, mockFetch } = await createTestBouncerIdentity();
    const handler = createAppHandler({ fetchImpl: mockFetch });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    const userSub = "usr_multibrowser";
    const idToken = await signIdToken(userSub);
    const accessToken = await signAccessToken(userSub);

    const connectBrowser = async (
      browserName: string,
      title: string,
      url: string,
      browserId: string,
    ): Promise<{ sock: WebSocket; browserPrefix: string }> => {
      const wsRes = await handler.fetch!(
        new Request(
          `http://127.0.0.1:8787/ws?token=${encodeURIComponent(idToken)}&browser=${browserId}`,
          { headers: { Upgrade: "websocket" } },
        ),
        env,
        ctx,
      );
      expect(wsRes.status).toBe(101);
      const sock = wsRes.webSocket!;
      let resolvePrefix!: (prefix: string) => void;
      const prefixPromise = new Promise<string>((resolve) => {
        resolvePrefix = resolve;
      });
      sock.accept();
      sock.addEventListener("message", (event) => {
        if (typeof event.data !== "string" || event.data === "pong") return;
        const msg = JSON.parse(event.data) as {
          type: string;
          browserPrefix?: string;
          commandId?: string;
          command?: { type: string };
        };
        if (msg.type === "connected" && msg.browserPrefix) {
          resolvePrefix(msg.browserPrefix);
        }
        if (msg.type === "command:dispatch" && msg.commandId && msg.command?.type === "browser_snapshot") {
          sock.send(
            JSON.stringify({
              type: "command:response",
              commandId: msg.commandId,
              ok: true,
              result: {
                type: "snapshot",
                url,
                title,
                yaml: `- heading "${title}" [ref=e1]`,
              },
            }),
          );
        }
      });
      // Both browsers deliberately share numeric tabId 101!
      sock.send(
        JSON.stringify({
          type: "tab:attached",
          tab: {
            tabId: 101,
            browserName,
            windowId: 1,
            url,
            title,
            activeTabGranted: true,
          },
        }),
      );
      return { sock, browserPrefix: await prefixPromise };
    };

    const chromeBrowserId = crypto.randomUUID();
    const chrome = await connectBrowser(
      "Chrome",
      "Flamingo",
      "https://flamingo.semistrict.com/",
      chromeBrowserId,
    );
    await new Promise((r) => setTimeout(r, 20));
    const brave = await connectBrowser(
      "Brave",
      "Hacker News",
      "https://news.ycombinator.com/",
      crypto.randomUUID(),
    );
    await new Promise((r) => setTimeout(r, 20));

    // Each browser gets its own one-symbol prefix, so tab 101 ("35") yields distinct short IDs.
    expect(chrome.browserPrefix).toMatch(/^[0-9a-hjkmnp-tv-z]$/);
    expect(brave.browserPrefix).not.toBe(chrome.browserPrefix);
    const chromeShareId = formatTabShareId(chrome.browserPrefix, 101);
    const braveShareId = formatTabShareId(brave.browserPrefix, 101);
    expect(chromeShareId).toBe(`${chrome.browserPrefix}35`);

    // List tabs shows both browsers' tabs with their share IDs
    const listRes = await handler.fetch!(
      mcpPost(accessToken, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "browser_tabs", arguments: { action: "list" } },
      }),
      env,
      ctx,
    );
    const listJson = (await listRes.json()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    const listText = listJson.result.content[0]?.text ?? "";
    expect(listText).toContain("Connected browsers: 2");
    expect(listText).toContain(`[Chrome] [Flamingo] (https://flamingo.semistrict.com/) tab=${chromeShareId}`);
    expect(listText).toContain(`[Brave] [Hacker News] (https://news.ycombinator.com/) tab=${braveShareId}`);

    // Select tab index 1 (Brave's tab 101) and verify snapshot routes to Brave
    const selectRes = await handler.fetch!(
      mcpPost(accessToken, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "browser_tabs", arguments: { action: "select", index: 1 } },
      }),
      env,
      ctx,
    );
    const selectJson = (await selectRes.json()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    const selectText = selectJson.result.content[0]?.text ?? "";
    expect(selectText).toContain("- Page Title: Hacker News");
    expect(selectText).toContain("- 1: (current) [Brave] [Hacker News]");

    // Subsequent browser_snapshot stays on Brave's tab
    const snapRes = await handler.fetch!(
      mcpPost(accessToken, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "browser_snapshot", arguments: {} },
      }),
      env,
      ctx,
    );
    const snapJson = (await snapRes.json()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    expect(snapJson.result.content[0]?.text).toContain("- Page Title: Hacker News");

    // GET /tab/<shareId> returns curl-friendly markdown agent instructions, case-insensitively
    const tabDocRes = await handler.fetch!(
      new Request(`http://127.0.0.1:8787/tab/${chromeShareId.toUpperCase()}`),
      env,
      ctx,
    );
    expect(tabDocRes.status).toBe(200);
    expect(tabDocRes.headers.get("content-type")).toContain("text/markdown");
    const tabDocText = await tabDocRes.text();
    expect(tabDocText).toContain(`tab=${chromeShareId}`);
    expect(tabDocText).toContain("npx -y mcporter call");

    for (const invalid of ["not-a-valid-id", "01m93gnm95f0ervcmmmmpcmnh4"]) {
      const invalidTabDocRes = await handler.fetch!(
        new Request(`http://127.0.0.1:8787/tab/${invalid}`),
        env,
        ctx,
      );
      expect(invalidTabDocRes.status).toBe(404);
    }

    // Passing a share ID to browser_snapshot targets and selects that exact browser's tab
    const snapshotTitleFor = async (tab: string, id: number) => {
      const res = await handler.fetch!(
        mcpPost(accessToken, {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "browser_snapshot", arguments: { tab } },
        }),
        env,
        ctx,
      );
      const json = (await res.json()) as {
        result: { content: Array<{ type: string; text: string }> };
      };
      return json.result.content[0]?.text ?? "";
    };
    expect(await snapshotTitleFor(chromeShareId, 4)).toContain("- Page Title: Flamingo");
    expect(await snapshotTitleFor(braveShareId, 5)).toContain("- Page Title: Hacker News");

    // Reconnecting with the same browser ID keeps the same prefix, so links survive reconnects
    chrome.sock.close(1000, "reconnect");
    await new Promise((r) => setTimeout(r, 20));
    const chromeAgain = await connectBrowser(
      "Chrome",
      "Flamingo",
      "https://flamingo.semistrict.com/",
      chromeBrowserId,
    );
    expect(chromeAgain.browserPrefix).toBe(chrome.browserPrefix);
    await new Promise((r) => setTimeout(r, 20));
    expect(await snapshotTitleFor(chromeShareId, 6)).toContain("- Page Title: Flamingo");

    chromeAgain.sock.close(1000, "done");
    brave.sock.close(1000, "done");
  });
});
