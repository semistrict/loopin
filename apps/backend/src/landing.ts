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
          visible, and access pauses automatically whenever a tab navigates.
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
          <span>Connect your AI assistant</span>
        </div>
        <p>Add loopin’s MCP address to your AI client and approve sign-in when prompted:</p>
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
          <span class="step-num">3</span>
          <span>Share a tab</span>
        </div>
        <p>
          Open any webpage, click the <strong>loopin</strong> icon in Chrome, and click
          <strong>Share this tab</strong>. If the tab moves to a new page, click the
          <strong>loopin</strong> icon once to resume sharing, or click
          <strong>Stop sharing</strong> anytime.
        </p>
      </section>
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
