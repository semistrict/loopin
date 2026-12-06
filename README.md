# loopin

Modern TypeScript pnpm monorepo for a Playwright-MCP-compatible AI agent browser-tab controller:

- **Chrome MV3 Extension (`apps/extension`)**: strictly uses `activeTab` + `scripting` + `storage` with **zero `host_permissions`**, a pure-JS AST interpreter (`acorn`) for CSP-safe `browser_evaluate`, and an optional **End-to-end encrypted (CLI only)** mode.
- **Open-Source Post-Quantum E2EE CLI & Local MCP Bridge (`apps/cli`)**: optional local CLI (`loopin snapshot`, `loopin click`, `loopin tabs`, etc.) and local stdio MCP server (`loopin mcp`). Uses CNSA 2.0 Level 5 + hybrid post-quantum E2EE (**ML-KEM-1024 + P-384** hybrid KEM, **ML-DSA-87** mutual signatures, **HKDF-SHA-384**, **AES-256-GCM**) with out-of-band pairing (`lp2.<prefix>.<keyId>.<secret>`), turning the Cloudflare backend into a blind ciphertext relay.
- **Cloudflare Workers + Per-User Durable Object (`apps/backend`)**: Streamable HTTP MCP server (`POST /mcp`) + blind E2EE relay (`GET /relay/peers`, `POST /relay/send`) + RFC 9728 Protected Resource metadata (`/.well-known/oauth-protected-resource`) backed by a per-user SQLite `UserDO` with WebSocket Hibernation.
- **Bouncer OAuth 2.1 Authentication (`https://bouncer.semistrict.com`)**:
  - Extension signs in via RFC 8628 Device Flow (`@bouncer/client`).
  - MCP clients (Claude Code, Cursor, Codex, etc.) authenticate via Bouncer OAuth 2.1 (DCR / CIMD / static `client_credentials`) and send ML-DSA-65 `at+jwt` access tokens verified via `verifyAccessToken()` from `@bouncer/client`.
- **Shared Protocol (`packages/protocol`)**: Zod schemas & discriminated TypeScript types shared between the extension and backend.
- **Host-independent Browser Agent (`packages/browser-agent`)**: the browser-side agent core (session, WebSocket, hosted commands, PQ E2EE relay), the in-page runtime (`page-runtime.js`) and the popup UI, written against a `BrowserPlatform` interface (`src/platform.ts`) that each host implements: the Chrome extension (`activeTab` access) and the Mac browser (permanent access).
- **Loopin for Mac (`apps/mac`)**: a native Swift/WKWebView tabbed browser with loopin built in. A hidden agent page runs `@loopin/browser-agent` over a native bridge (`web/src/host-bridge.ts`); the toolbar button opens the shared popup in a popover.

## Monorepo Layout

```text
packages/
  protocol/       # @loopin/protocol — shared Playwright-MCP command, PQ E2EE crypto, relay, WS, and auth schemas
  browser-agent/  # @loopin/browser-agent — host-independent agent core, page runtime, and popup UI
  mcp-tools/      # @loopin/mcp-tools — MCP tool registry and result formatting shared by the hosted and CLI MCP servers
apps/
  backend/      # @loopin/backend — Cloudflare Worker MCP server + blind E2EE relay + per-user SQLite UserDO
  cli/          # @loopin/cli — open-source post-quantum E2EE CLI (`loopin`) and local stdio MCP bridge (`loopin mcp`)
  extension/    # @loopin/extension — Chrome MV3 host of @loopin/browser-agent (activeTab only, no host_permissions)
  mac/          # @loopin/mac — Mac browser (Swift package + web/ agent and popup pages) hosting @loopin/browser-agent
```

`pnpm build`, `pnpm typecheck` and `pnpm test` cover only TypeScript, so they also run on Linux; the Mac app's Swift build, tests and bundling have their own scripts (below).

## Quick Start

```bash
pnpm install
pnpm cf-typegen
pnpm build
pnpm typecheck
pnpm test
```

### Local Development

1. Start the Cloudflare Workers MCP backend:

   ```bash
   pnpm dev:backend
   ```

2. Build the Chrome extension into `~/.loopin/extension`, one directory for every checkout and worktree:

   ```bash
   pnpm install:extension
   ```

3. Load `~/.loopin/extension` once as an unpacked extension at `chrome://extensions`. To update it, run the command again from any worktree and reload loopin there. The manifest's `key` gives the build the published extension's ID wherever its directory is: the one origin the backend's `/auth` routes answer (`EXTENSION_ORIGINS`). `pnpm dev:extension` watches into `apps/extension/dist` instead, for a build you load from the worktree you are working in.
4. Open the loopin popup on any webpage, click **Sign in**, then switch on **This tab**.
5. Click **Copy** and paste the short share link (e.g. `https://loopin.semistrict.com/tab/k3v`) into your agent. The link serves agent instructions; its ID is this browser's one-character prefix plus the Chrome tab ID in base32.

### Loopin for Mac

Requires macOS 15+ and a Swift 6 toolchain (Xcode or the command line tools).

```bash
pnpm start:mac        # build the web pages and Loopin.app (apps/mac/build/), then open it
pnpm bundle:mac       # just build apps/mac/build/Loopin.app
pnpm test:swift       # Swift unit tests (bridge contract, storage, tab order, address bar)
pnpm self-check:mac   # bundle, then drive the real agent core in the real app (below)
```

In the app, click the loopin toolbar button, **Sign in** (Bouncer opens in a new tab), and switch on **This tab**. Shared tabs are marked in the sidebar; the agent can use them until you switch them off or press **Stop** on the page. Sharing ends when the app quits, since tab IDs start over on every launch.

The self-check (`apps/mac/scripts/self-check.mjs`) launches the app with throwaway storage and `--self-check`: the agent page boots the core, starts and cancels a Bouncer device login, then, signed in with a stand-in session against an in-page fake backend, runs every agent command through the core's WebSocket dispatch on a local fixture page, example.com and github.com; the app clicks the popover's Copy button and a link, and the page overlay's Stop button, like a user. It prints each check and writes `apps/mac/self-check/out/report.json` with popover, tab and toolbar images. It needs network access.

### Optional Post-Quantum End-to-End Encrypted CLI (Blind Relay Mode)

If you want the Cloudflare backend to act strictly as a blind ciphertext proxy (unable to read URLs, titles, snapshots, screenshots, clicks, or typed text):

1. Build and sign in with the open-source CLI (Bouncer certifies your CLI's post-quantum keys directly — confirm the displayed fingerprint on Bouncer before approving):

   ```bash
   pnpm --filter @loopin/cli build
   node apps/cli/dist/cli.js login
   ```

2. Sign in to the loopin Chrome extension (`0.6.0+`, which also certifies its `ML-KEM-1024 + P-384` + `ML-DSA-87` keys directly with Bouncer). No manual `loopin pair` step is required! Optionally switch on **Encrypted CLI only** in the extension popup to block hosted `/mcp` commands and stop sending plaintext tab URLs/titles to Cloudflare.
3. Use either direct CLI subcommands or the local stdio MCP server:

   ```bash
   loopin tabs
   loopin snapshot
   loopin mcp    # Local stdio Playwright-MCP server over PQ E2EE (e.g. `claude mcp add loopin -- loopin mcp`)
   ```

   Manage or revoke any certified device anytime under **Your devices** on Bouncer (`https://bouncer.semistrict.com/`). Manual out-of-band pairing (`loopin pair lp2....`) remains available as an optional fallback.

### Deploying Everything

Redeploy both the Cloudflare Worker backend and the Chrome Web Store extension in one command (uses keyless `gcloud` service-account impersonation configured in gitignored `apps/extension/.env.cws`):

```bash
pnpm redeploy            # or: pnpm run deploy
pnpm run deploy:backend  # Cloudflare Worker only
pnpm run deploy:extension # Build dist + .zip/.crx + upload & submit to CWS
```

## Playwright-MCP-Compatible Tools

- `browser_snapshot` — YAML accessibility tree snapshot with `[ref=eN]` element refs (`onlyInteractive`, `includePatterns`)
- `browser_click` — Click or double-click an element by `ref`
- `browser_hover` — Hover over an element by `ref`
- `browser_drag` — Drag and drop between `startRef` and `endRef`
- `browser_select_option` — Select dropdown option(s) by value or label
- `browser_type` — Type text into an editable element (`submit`, `slowly`)
- `browser_press_key` — Press a keyboard key
- `browser_navigate` / `browser_navigate_back` / `browser_navigate_forward` — Navigate the shared tab (same-origin navigations keep Chrome's `activeTab` grant and return a fresh snapshot; cross-origin navigations revoke it until the user clicks loopin once)
- `browser_take_screenshot` — Capture the visible viewport as an MCP image (`png` or `jpeg`)
- `browser_wait_for` — Wait for time, text to appear, or text to disappear
- `browser_evaluate` — Evaluate JavaScript on the page or a target `ref` using loopin's zero-`eval` JS-in-JS AST interpreter
- `browser_done` — Tell the user you have finished in the tab: the page shows a green ✓ with your optional `message` (e.g. "Token created") and the toolbar badge reads `DONE`; any later command clears it
- `browser_tabs` — Inspect extension connection status and shared tab state
