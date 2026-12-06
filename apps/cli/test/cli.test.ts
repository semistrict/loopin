import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  EncryptedRpcRequestSchema,
  RelaySendRequestSchema,
  formatPairingToken,
  formatTabShareId,
  generateBrowserIdentity,
  generatePairingSecret,
  openPairHelloEnvelope,
  openRpcRequestEnvelope,
  sealPairAckEnvelope,
  sealRpcResponseEnvelope,
  type RelaySendResponse,
} from "@loopin/protocol";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli";
import { LoopinRelayClient } from "../src/client";
import { createMemoryConfigStore } from "../src/config";
import { createLocalE2eeMcpServer } from "../src/mcp-stdio";

async function createMockDumbRelayAndBrowser() {
  const browserPrefix = "k";
  const browserIdentity = await generateBrowserIdentity();
  let pairingSecret: string | null = generatePairingSecret();
  const pairingToken = formatPairingToken({
    browserPrefix,
    browserKeyId: browserIdentity.keyId,
    pairingSecret,
  });
  const pairedClients = new Map<string, string>();
  const relayInterceptedBodies: string[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(url).pathname;

    if (pathname === "/relay/peers") {
      return new Response(
        JSON.stringify({ peers: [{ browserPrefix, connectionId: "conn_1" }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (pathname === "/relay/send") {
      const rawBody = String(init?.body ?? "");
      relayInterceptedBodies.push(rawBody);
      const req = RelaySendRequestSchema.parse(JSON.parse(rawBody));

      if (req.browserPrefix !== browserPrefix) {
        const res: RelaySendResponse = {
          ok: false,
          error: { code: "PEER_OFFLINE", message: "Offline" },
        };
        return new Response(JSON.stringify(res), { status: 200 });
      }

      if (req.envelope.kind === "pair:hello") {
        if (!pairingSecret) {
          const res: RelaySendResponse = {
            ok: false,
            error: { code: "PAIRING_NOT_ACTIVE", message: "No active pairing" },
          };
          return new Response(JSON.stringify(res), { status: 200 });
        }
        const opened = await openPairHelloEnvelope({
          envelope: req.envelope,
          browserIdentity,
          pairingSecret,
        });
        pairingSecret = null;
        pairedClients.set(opened.cliKeyId, opened.cliSignPublicKey);
        const ack = await sealPairAckEnvelope({
          envelopeId: req.envelope.envelopeId,
          browserIdentity,
          cliKeyId: opened.cliKeyId,
          browserPrefix,
          browserName: "Brave",
          responseKey: opened.responseKey,
        });
        const resText = JSON.stringify({ ok: true, envelope: ack } satisfies RelaySendResponse);
        relayInterceptedBodies.push(resText);
        return new Response(resText, { status: 200 });
      }

      const cliSignPub = pairedClients.get(req.envelope.senderKeyId);
      if (!cliSignPub) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: { code: "UNPAIRED_CLIENT", message: "Not paired" },
          } satisfies RelaySendResponse),
          { status: 200 },
        );
      }

      const opened = await openRpcRequestEnvelope({
        envelope: req.envelope,
        browserIdentity,
        cliSignPublicKey: cliSignPub,
        expectedSenderKeyId: req.envelope.senderKeyId,
      });
      const rpc = EncryptedRpcRequestSchema.parse(opened.payload);

      let responsePayload: unknown;
      if (rpc.type === "tabs:list") {
        responsePayload = {
          type: "tabs:list",
          browserPrefix,
          browserName: "Brave",
          tabs: [
            {
              tabId: 11,
              shareId: formatTabShareId(browserPrefix, 11),
              url: "https://private.acme.internal/secrets",
              title: "Top Secret Roadmap",
              activeTabGranted: true,
            },
          ],
        };
      } else if (rpc.command.type === "browser_snapshot") {
        responsePayload = {
          type: "tab:command:result",
          tabId: 11,
          shareId: formatTabShareId(browserPrefix, 11),
          result: {
            type: "snapshot",
            url: "https://private.acme.internal/secrets",
            title: "Top Secret Roadmap",
            yaml: '- heading "Top Secret Roadmap" [ref=e1]\n- button "Deploy" [ref=e2]',
          },
        };
      } else if (rpc.command.type === "browser_evaluate") {
        responsePayload = {
          type: "tab:command:result",
          tabId: 11,
          shareId: formatTabShareId(browserPrefix, 11),
          result: {
            type: "evaluate",
            valueJson: '"Top Secret Roadmap"',
          },
        };
      } else if (rpc.command.type === "browser_take_screenshot") {
        responsePayload = {
          type: "tab:command:result",
          tabId: 11,
          shareId: formatTabShareId(browserPrefix, 11),
          result: {
            type: "screenshot",
            mimeType: "image/png",
            base64: Buffer.from("PNG_BYTES").toString("base64"),
          },
        };
      } else {
        responsePayload = {
          type: "tab:command:result",
          tabId: 11,
          shareId: formatTabShareId(browserPrefix, 11),
          result: {
            type: "snapshot",
            url: "https://private.acme.internal/secrets",
            title: "Top Secret Roadmap",
            yaml: '- heading "Clicked" [ref=e1]',
          },
        };
      }

      const resEnv = await sealRpcResponseEnvelope({
        envelopeId: req.envelope.envelopeId,
        browserIdentity,
        cliKeyId: req.envelope.senderKeyId,
        kemCiphertextHashB64u: opened.kemCiphertextHashB64u,
        responseKey: opened.responseKey,
        payload: responsePayload,
      });
      const resText = JSON.stringify({ ok: true, envelope: resEnv } satisfies RelaySendResponse);
      relayInterceptedBodies.push(resText);
      return new Response(resText, { status: 200 });
    }

    return new Response("Not found", { status: 404 });
  };

  return { pairingToken, browserPrefix, mockFetch, relayInterceptedBodies };
}

function makeSignedInStore() {
  return createMemoryConfigStore({
    origin: "https://loopin.example.test",
    session: {
      token: "bws1.test-session",
      refreshAt: Math.floor(Date.now() / 1000) + 3600,
      user: {
        sub: "usr_test",
        role: "member",
        roles: ["member"],
        permissions: [],
        appRole: "member",
        isAdmin: false,
        waitlisted: false,
      },
    },
  });
}

describe("@loopin/cli post-quantum E2EE CLI & local stdio MCP", () => {
  it("pairs, lists tabs, snapshots, evaluates, saves screenshots, and keeps relay completely blind", async () => {
    const { pairingToken, mockFetch, relayInterceptedBodies } = await createMockDumbRelayAndBrowser();
    const store = makeSignedInStore();

    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, {
        store,
        fetchImpl: mockFetch,
        io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const pair = await run(["pair", pairingToken, "--name", "dev-laptop"]);
    expect(pair.code).toBe(0);
    expect(pair.stdout).toContain("Paired with Brave");
    expect(pair.stdout).toContain("MLKEM1024-P384+MLDSA87+AES256GCM");

    const status = await run(["status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("Brave");
    expect(status.stdout).toContain("[online]");

    const tabs = await run(["tabs"]);
    expect(tabs.code).toBe(0);
    expect(tabs.stdout).toContain("Top Secret Roadmap");
    expect(tabs.stdout).toContain("tab=kb");

    const snap = await run(["snapshot", "--tab", "kb"]);
    expect(snap.code).toBe(0);
    expect(snap.stdout).toContain("https://private.acme.internal/secrets");
    expect(snap.stdout).toContain('button "Deploy" [ref=e2]');

    const evalRes = await run(["eval", "() => document.title"]);
    expect(evalRes.code).toBe(0);
    expect(evalRes.stdout).toBe('"Top Secret Roadmap"');

    const tmp = mkdtempSync(join(tmpdir(), "loopin-cli-test-"));
    try {
      const shotPath = join(tmp, "shot.png");
      const shot = await run(["screenshot", "--raw", "--out", shotPath]);
      expect(shot.code).toBe(0);
      expect(readFileSync(shotPath, "utf8")).toBe("PNG_BYTES");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // Prove the dumb relay never saw ANY plaintext URL, title, DOM, command, or screenshot bytes
    const allRelayTraffic = relayInterceptedBodies.join("\n");
    expect(allRelayTraffic).not.toContain("private.acme.internal");
    expect(allRelayTraffic).not.toContain("Top Secret Roadmap");
    expect(allRelayTraffic).not.toContain("document.title");
    expect(allRelayTraffic).not.toContain("Deploy");
    expect(allRelayTraffic).not.toContain(Buffer.from("PNG_BYTES").toString("base64"));

    const unpair = await run(["unpair", "k"]);
    expect(unpair.code).toBe(0);
    expect(unpair.stdout).toContain("Unpaired browser(s): k");
  });

  it("exposes Playwright-MCP tools over local MCP server backed by PQ E2EE relay", async () => {
    const { pairingToken, mockFetch, relayInterceptedBodies } = await createMockDumbRelayAndBrowser();
    const store = makeSignedInStore();
    const relayClient = new LoopinRelayClient({ store, fetchImpl: mockFetch });
    await relayClient.pair(pairingToken, "claude-code-local");

    const server = createLocalE2eeMcpServer(relayClient);
    const mcpClient = new Client({ name: "test-agent", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
    try {
      const tools = await mcpClient.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("browser_snapshot");
      expect(names).toContain("browser_click");
      expect(names).toContain("browser_evaluate");
      expect(names).toContain("browser_tabs");

      const snap = await mcpClient.callTool({
        name: "browser_snapshot",
        arguments: { tab: "kb" },
      });
      const text = (snap.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      expect(text).toContain("https://private.acme.internal/secrets");
      expect(text).toContain('heading "Top Secret Roadmap"');

      const evalResult = await mcpClient.callTool({
        name: "browser_evaluate",
        arguments: { function: "() => document.title" },
      });
      expect((evalResult.content as Array<{ type: string; text?: string }>)[0]?.text).toBe(
        '- Result: "Top Secret Roadmap"',
      );

      // Relay still saw zero plaintext!
      const allRelayTraffic = relayInterceptedBodies.join("\n");
      expect(allRelayTraffic).not.toContain("Top Secret Roadmap");
      expect(allRelayTraffic).not.toContain("private.acme.internal");
    } finally {
      await mcpClient.close();
      await server.close();
    }
  });
});
