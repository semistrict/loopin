# loopin

Modern TypeScript pnpm monorepo for a Playwright-MCP-compatible AI agent browser-tab controller:

- **Chrome MV3 Extension (`apps/extension`)**: strictly uses `activeTab` + `scripting` + `storage` with **zero `host_permissions`** and a pure-JS AST interpreter (`acorn`) for CSP-safe `browser_evaluate`.
- **Cloudflare Workers + Per-User Durable Object MCP Server (`apps/backend`)**: Streamable HTTP MCP server (`POST /mcp`) + RFC 9728 Protected Resource metadata (`/.well-known/oauth-protected-resource`) backed by a per-user SQLite `UserDO` with WebSocket Hibernation.
- **Bouncer OAuth 2.1 Authentication (`https://bouncer.semistrict.com`)**:
  - Extension signs in via RFC 8628 Device Flow (`@bouncer/client`).
  - MCP clients (Claude Code, Cursor, Codex, etc.) authenticate via Bouncer OAuth 2.1 (DCR / CIMD / static `client_credentials`) and send ML-DSA-65 `at+jwt` access tokens verified via `verifyAccessToken()` from `@bouncer/client`.
- **Shared Protocol (`packages/protocol`)**: Zod schemas & discriminated TypeScript types shared between the extension and backend.

## Monorepo Layout

```text
packages/
  protocol/     # @loopin/protocol — shared Playwright-MCP command, result, WS, and auth schemas
apps/
  backend/      # @loopin/backend — Cloudflare Worker MCP server + per-user SQLite UserDO
  extension/    # @loopin/extension — Chrome MV3 extension (activeTab only, no host_permissions)
```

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
- `browser_navigate` / `browser_navigate_back` / `browser_navigate_forward` — Navigate the shared tab (revokes Chrome's `activeTab` grant until the user clicks loopin once)
- `browser_take_screenshot` — Capture the visible viewport as an MCP image (`png` or `jpeg`)
- `browser_wait_for` — Wait for time, text to appear, or text to disappear
- `browser_evaluate` — Evaluate JavaScript on the page or a target `ref` using loopin's zero-`eval` JS-in-JS AST interpreter
- `browser_tabs` — Inspect extension connection status and shared tab state
