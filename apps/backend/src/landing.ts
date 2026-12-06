export function renderLandingHtml(origin: string): string {
  const mcpUrl = `${origin.replace(/\/+$/, "")}/mcp`;
  const claudeCmd = `claude mcp add --transport http loopin ${mcpUrl}`;
  const jsonConfig = JSON.stringify(
    {
      mcpServers: {
        loopin: {
          type: "http",
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>loopin</title>
    <style>
      :root {
        color-scheme: dark;
        --bg: #0c0d10;
        --surface: #14161b;
        --surface-2: #1b1e25;
        --border: rgba(255, 255, 255, 0.09);
        --border-strong: rgba(255, 255, 255, 0.16);
        --text: #f4f4f5;
        --secondary: #a1a1aa;
        --muted: #71717a;
        --accent: #3b82f6;
        --green: #22c55e;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
        -webkit-font-smoothing: antialiased;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        background: radial-gradient(circle at 50% -10%, rgba(59, 130, 246, 0.14), transparent 55%), var(--bg);
        color: var(--text);
        line-height: 1.55;
      }
      .wrap {
        max-width: 620px;
        margin: 0 auto;
        padding: 56px 24px 72px;
        display: flex;
        flex-direction: column;
        gap: 24px;
      }
      header {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .brand {
        display: inline-flex;
        align-items: center;
        gap: 10px;
      }
      .brand-name {
        font-size: 20px;
        font-weight: 700;
        letter-spacing: -0.025em;
      }
      h1 {
        margin: 4px 0 0;
        font-size: clamp(25px, 4vw, 32px);
        line-height: 1.2;
        letter-spacing: -0.03em;
      }
      .lead {
        margin: 0;
        color: var(--secondary);
        font-size: 15px;
      }
      .card {
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 14px;
        padding: 18px 20px;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .step-title {
        display: flex;
        align-items: center;
        gap: 9px;
        font-size: 14px;
        font-weight: 600;
      }
      .step-num {
        width: 22px;
        height: 22px;
        border-radius: 999px;
        background: var(--surface-2);
        border: 1px solid var(--border-strong);
        color: var(--text);
        font-size: 11.5px;
        font-weight: 600;
        display: grid;
        place-items: center;
        flex-shrink: 0;
      }
      p {
        margin: 0;
        color: var(--secondary);
        font-size: 13.5px;
      }
      .code-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        background: var(--bg);
        border: 1px solid var(--border);
        border-radius: 10px;
        padding: 10px 12px;
      }
      code, pre {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
      }
      .code-row code {
        font-size: 12.5px;
        color: var(--text);
        overflow-x: auto;
        white-space: nowrap;
      }
      details {
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--bg);
        overflow: hidden;
      }
      summary {
        padding: 9px 12px;
        font-size: 12px;
        color: var(--muted);
        cursor: pointer;
        user-select: none;
      }
      summary:hover { color: var(--secondary); }
      pre {
        margin: 0;
        padding: 0 12px 12px;
        font-size: 12px;
        color: var(--secondary);
        overflow-x: auto;
      }
      button {
        border: 1px solid var(--border-strong);
        background: var(--surface-2);
        color: var(--text);
        border-radius: 8px;
        padding: 6px 11px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
      }
      button:hover { background: #242833; }
    </style>
  </head>
  <body>
    <main class="wrap">
      <header>
        <div class="brand">
          <svg width="28" height="28" viewBox="0 0 128 128" fill="none" aria-hidden="true">
            <rect x="8" y="8" width="112" height="112" rx="28" fill="#181b23" stroke="rgba(255,255,255,0.14)" stroke-width="3" />
            <path d="M 64 34 A 30 30 0 1 0 94 64" stroke="#3b82f6" stroke-width="11.5" stroke-linecap="round" />
            <circle cx="64" cy="64" r="5" fill="#e4e4e7" />
            <circle cx="87" cy="41" r="9.5" fill="#22c55e" />
          </svg>
          <span class="brand-name">loopin</span>
        </div>
        <h1>Let your AI agent use your active browser tab.</h1>
        <p class="lead">
          Share one or more tabs—even across browsers—with your AI assistant. Nothing else is
          visible, access pauses automatically when a tab switches origins, and optional
          post-quantum end-to-end encryption keeps our relay completely blind.
        </p>
      </header>

      <section class="card">
        <div class="step-title">
          <span class="step-num">1</span>
          <span>Install the Chrome extension</span>
        </div>
        <p>
          Install the <strong>loopin</strong> extension in Chrome, click its icon in your toolbar,
          and click <strong>Sign in</strong>.
        </p>
      </section>

      <section class="card">
        <div class="step-title">
          <span class="step-num">2</span>
          <span>Connect your AI assistant (Hosted MCP or E2EE CLI)</span>
        </div>
        <p><strong>Option A — Hosted MCP</strong> (zero-install OAuth 2.1):</p>
        <div class="code-row">
          <code id="mcp-url">${mcpUrl}</code>
          <button type="button" data-copy="mcp-url">Copy</button>
        </div>
        <div class="code-row">
          <code id="claude-cmd">${claudeCmd}</code>
          <button type="button" data-copy="claude-cmd">Copy</button>
        </div>
        <details>
          <summary>JSON configuration</summary>
          <pre><code>${jsonConfig}</code></pre>
        </details>
      </section>

      <section class="card">
        <div class="step-title">
          <span class="step-num" style="border-color:rgba(34,197,94,0.45);color:#4ade80;">PQ</span>
          <span>Option B — Open-Source End-to-End Encrypted CLI</span>
        </div>
        <p>
          Want <strong>loopin</strong>’s Cloudflare backend to act strictly as a
          <strong>blind ciphertext proxy</strong> that cannot see URLs, titles, snapshots,
          screenshots, or commands? Use the open-source <code>loopin</code> CLI (direct commands or
          local stdio MCP bridge).
        </p>
        <p>
          Every command and response is encrypted end-to-end with post-quantum
          <code>ML-KEM-1024 + P-384</code>, <code>ML-DSA-87</code>, <code>HKDF-SHA-384</code>, and
          <code>AES-256-GCM</code> after a one-time out-of-band pairing code.
        </p>
        <div class="code-row">
          <code id="cli-login">loopin login</code>
          <button type="button" data-copy="cli-login">Copy</button>
        </div>
        <div class="code-row">
          <code id="cli-pair">loopin pair &lt;code-from-extension-popup&gt;</code>
          <button type="button" data-copy="cli-pair">Copy</button>
        </div>
        <div class="code-row">
          <code id="cli-mcp">claude mcp add loopin -- loopin mcp</code>
          <button type="button" data-copy="cli-mcp">Copy</button>
        </div>
        <p>
          Toggle <strong>Encrypted CLI only</strong> in the extension popup to block hosted
          <code>/mcp</code> and keep all tab metadata off Cloudflare, or run commands directly with
          <code>loopin tabs</code> and <code>loopin snapshot</code>.
        </p>
      </section>

      <section class="card">
        <div class="step-title">
          <span class="step-num">3</span>
          <span>Share a tab</span>
        </div>
        <p>
          Open any webpage, click the <strong>loopin</strong> icon in Chrome, and switch on
          <strong>This tab</strong>. Same-origin navigations stay active automatically; if the tab
          switches to another origin, click the <strong>loopin</strong> icon once to resume, or
          click <strong>Stop</strong> anytime.
        </p>
      </section>

      <p style="font-size:12px;color:var(--muted);text-align:center;display:flex;justify-content:center;gap:14px;">
        <a href="/skill.md" style="color:var(--muted);text-decoration:underline;">Agent Skill Guide</a>
        <a href="https://github.com/semistrict/loopin" style="color:var(--muted);text-decoration:underline;">Open Source (GitHub)</a>
        <a href="/privacy" style="color:var(--muted);text-decoration:underline;">Privacy Policy</a>
      </p>
    </main>

    <script>
      document.querySelectorAll("[data-copy]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const target = document.getElementById(btn.getAttribute("data-copy"));
          if (!target) return;
          navigator.clipboard.writeText(target.textContent || "");
          const prev = btn.textContent;
          btn.textContent = "Copied";
          setTimeout(() => { btn.textContent = prev; }, 1200);
        });
      });
    </script>
  </body>
</html>`;
}

export function renderPrivacyHtml(origin: string): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>loopin — Privacy Policy</title>
    <style>
      :root {
        color-scheme: dark;
        --bg: #0c0d10;
        --surface: #14161b;
        --border: rgba(255, 255, 255, 0.09);
        --text: #f4f4f5;
        --secondary: #a1a1aa;
        --muted: #71717a;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
        -webkit-font-smoothing: antialiased;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        background: var(--bg);
        color: var(--text);
        line-height: 1.6;
      }
      .wrap {
        max-width: 640px;
        margin: 0 auto;
        padding: 48px 24px 72px;
        display: flex;
        flex-direction: column;
        gap: 20px;
      }
      a { color: #93c5fd; text-decoration: none; }
      a:hover { text-decoration: underline; }
      h1 { margin: 0; font-size: 28px; letter-spacing: -0.025em; }
      h2 { margin: 8px 0 6px; font-size: 16px; color: var(--text); }
      p, li { margin: 0; color: var(--secondary); font-size: 14px; }
      ul { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px; }
      .card {
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 14px;
        padding: 18px 20px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .meta { font-size: 12.5px; color: var(--muted); }
      code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
    </style>
  </head>
  <body>
    <main class="wrap">
      <div>
        <a href="/">&larr; loopin</a>
      </div>
      <div>
        <h1>Privacy Policy</h1>
        <p class="meta">Last updated: December 4, 2026 &middot; ${cleanOrigin}</p>
      </div>

      <section class="card">
        <h2>Overview</h2>
        <p>
          <strong>loopin</strong> is a Chrome extension and MCP relay service that lets you
          explicitly share individual browser tabs with your own authenticated AI assistant.
          loopin requests Chrome’s <code>activeTab</code> permission only and declares zero host
          permissions—it cannot read or access any tab you have not explicitly chosen to share.
        </p>
      </section>

      <section class="card">
        <h2>Data We Collect and Process</h2>
        <ul>
          <li>
            <strong>Authentication information:</strong> Sign-in is provided by Bouncer
            (<code>bouncer.semistrict.com</code>), which issues an anonymous, app-specific user
            identifier and OAuth tokens. loopin never receives or stores your email address.
          </li>
          <li>
            <strong>Shared tab content (only when explicitly enabled):</strong> When you click
            <strong>Share this tab</strong> and your authenticated MCP client issues a tool call,
            loopin transmits only the requested data from that shared tab (such as page URL, title,
            accessibility snapshot, viewport screenshot, or command output) to your connected client.
          </li>
          <li>
            <strong>Optional post-quantum end-to-end encrypted mode:</strong> When you enable
            <strong>Encrypted CLI only</strong> in the extension and pair the open-source
            <code>loopin</code> CLI, tab URLs, titles, commands, snapshots, and screenshots are
            encrypted end-to-end (<code>ML-KEM-1024 + P-384</code>, <code>ML-DSA-87</code>,
            <code>AES-256-GCM</code>). In this mode, loopin’s Cloudflare backend acts solely as a
            blind ciphertext relay and does not inspect or store your tab metadata or payloads.
          </li>
          <li>
            <strong>Local extension storage:</strong> Your browser stores your session tokens,
            local encryption keys, and the list of currently shared tabs in
            <code>chrome.storage.local</code> so the extension can maintain your connection.
          </li>
        </ul>
      </section>

      <section class="card">
        <h2>How Data Is Used and Stored</h2>
        <ul>
          <li>
            Data from shared tabs is processed solely to execute the browser actions requested by
            your own authenticated AI assistant.
          </li>
          <li>
            Each user’s session runs in an isolated per-user Durable Object on Cloudflare Workers.
            Recent command results are retained up to the most recent 100 commands in your isolated
            session state to support tool execution and reliability, and are never shared with other
            users.
          </li>
          <li>
            We do <strong>not</strong> sell user data, use it for advertising or tracking, or share
            it with third parties outside providing the core service you explicitly invoke.
          </li>
        </ul>
      </section>

      <section class="card">
        <h2>Your Controls</h2>
        <ul>
          <li>
            <strong>Pause on navigation:</strong> Whenever a shared tab navigates to a new page,
            Chrome revokes <code>activeTab</code> access automatically until you click loopin again.
          </li>
          <li>
            <strong>Stop sharing or sign out:</strong> You can stop sharing any individual tab, stop
            sharing all tabs, or sign out at any time from the loopin popup to revoke your session
            and clear local extension storage.
          </li>
        </ul>
      </section>

      <section class="card">
        <h2>Contact</h2>
        <p>
          For privacy questions or data deletion requests, contact
          <a href="mailto:privacy@semistrict.com">privacy@semistrict.com</a>.
        </p>
      </section>
    </main>
  </body>
</html>`;
}
