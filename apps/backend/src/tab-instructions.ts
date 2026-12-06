export function renderTabInstructionsMarkdown(origin: string, shareId: string): string {
  const base = origin.replace(/\/+$/, "");
  const mcpUrl = `${base}/mcp`;
  const skillUrl = `${base}/skill.md`;

  return [
    "# loopin shared browser tab",
    "",
    `The user shared a browser tab with you via loopin (tab ID: \`${shareId}\`).`,
    "",
    "## Quick start",
    "",
    "Snapshot and select this tab (authenticates via OAuth on first use):",
    "",
    "```bash",
    `npx -y mcporter call '${mcpUrl}.browser_snapshot' tab=${shareId}`,
    "```",
    "",
    `If you are not yet authenticated: \`npx -y mcporter auth ${mcpUrl}\``,
    `Native MCP clients: connect to \`${mcpUrl}\` and call \`browser_snapshot\` with \`{ "tab": "${shareId}" }\`.`,
    "",
    "## Extension behavior & full guide",
    "",
    `- **Read once per session**: [${skillUrl}](${skillUrl}) — covers same-origin permission persistence, on-page visual cursor & top bar (with user Stop button), toolbar activity badges, and tool usage.`,
    `- Quick reminders: same-origin navigations keep access automatically (only switching origins returns \`ACTIVE_TAB_REQUIRED\`); pass clear \`element\` descriptions because they appear live on the user's screen.`,
    "",
  ].join("\n");
}

export function renderLoopinSkillMarkdown(origin: string): string {
  const base = origin.replace(/\/+$/, "");
  const mcpUrl = `${base}/mcp`;

  return [
    "---",
    "name: loopin",
    "description: Control a user-shared browser tab via loopin MCP with activeTab permissions and live visual feedback.",
    "---",
    "",
    "# loopin Agent Guide",
    "",
    `loopin lets an AI agent inspect and drive browser tabs the user explicitly shares via the loopin Chrome extension (MCP endpoint: \`${mcpUrl}\`).`,
    "",
    "## Connecting & selecting a tab",
    "",
    "- CLI (`mcporter`):",
    "  - Authenticate once: `npx -y mcporter auth " + mcpUrl + "`",
    "  - Snapshot & select a shared tab: `npx -y mcporter call '" + mcpUrl + ".browser_snapshot' tab=<shareId>`",
    "  - List tools & schemas: `npx -y mcporter list " + mcpUrl + " --schema`",
    "  - List shared tabs: `npx -y mcporter call '" + mcpUrl + ".browser_tabs' action=list`",
    "- Native MCP clients (Claude Code, Codex, Cursor, etc.):",
    `  - Streamable HTTP URL: \`${mcpUrl}\` (OAuth 2.1 auto-discovered via RFC 9728).`,
    "  - Call `browser_snapshot` with `{ \"tab\": \"<shareId>\" }` to select and inspect the tab.",
    "",
    "## Permission model (`activeTab`, zero host permissions)",
    "",
    "loopin uses Chrome's `activeTab` permission with strictly zero host permissions:",
    "",
    "- **Same-origin navigations keep access automatically.** Clicking links, submitting forms, or calling `browser_navigate` / `browser_navigate_back` / `browser_navigate_forward` within the same origin (for example across pages under `https://github.com/settings/...`) preserves `activeTab`. loopin waits for the page load to settle and returns a fresh snapshot directly — do **not** ask the user to click the extension again.",
    "- **Cross-origin navigations revoke `activeTab`.** Jumping to a different origin (including redirects through an external SSO/OAuth domain) causes Chrome to revoke the grant. The tool returns a `navigated` note or `ACTIVE_TAB_REQUIRED`; ask the user to click the loopin toolbar icon once on that tab to resume.",
    "- **Restricted pages** (`chrome://`, Chrome Web Store, etc.) cannot be scripted (`RESTRICTED_URL`).",
    "",
    "## What the user sees while you work",
    "",
    "Every command you run produces visible feedback on the user's browser so they stay in the loop:",
    "",
    "- **On-page autonomous cursor & glow:** A colored cursor glides across the page to targeted elements, highlights the element, plays click ripples, and shows a subtle viewport edge glow while a command executes (blue for read/query commands, violet for mutations).",
    "- **Clear `element` labels matter:** The `element` description you pass to `browser_click`, `browser_type`, `browser_hover`, `browser_select_option`, `browser_drag`, and `browser_evaluate` is displayed directly next to the cursor and in the floating top pill. Keep it short and human-readable (e.g. `Generate token`, `Expiration dropdown`).",
    "- **Floating top status bar & Stop button:** A compact pill at the top of the page shows your live or recent activity (for 3 minutes after a query or mutation) alongside a **Stop** button. If the user clicks **Stop**, the tab detaches immediately and subsequent commands fail with `TAB_NOT_FOUND` — respect that and do not ask to reconnect unless they want to continue.",
    "- **Chrome toolbar badge:** The loopin toolbar icon reflects live and recent activity (last 3 minutes): blue `QRY` for queries (`browser_snapshot`, `browser_take_screenshot`, `browser_wait_for`, `browser_hover`), violet `ACT`/`MUT` for mutations (`browser_click`, `browser_type`, `browser_select_option`, `browser_drag`, `browser_press_key`, `browser_navigate`, `browser_evaluate`), green `ON` when idle, and amber `!` when paused after a cross-origin navigation.",
    "",
    "## Best practices",
    "",
    "- Prefer `browser_snapshot` (optionally with `onlyInteractive: true` or `includePatterns`) over `browser_take_screenshot` for reading state and locating `ref`s.",
    "- `browser_take_screenshot` temporarily hides the loopin overlay during capture so screenshots stay clean.",
    "- Avoid unnecessary mutations when a read-only command suffices — mutations flip both the on-page bar and toolbar badge to violet for 3 minutes.",
    "- Never ask the user to bypass passkeys, 2FA, or sudo prompts automatically; pause and let the user complete sensitive confirmations themselves.",
    "",
  ].join("\n");
}
