import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STOP_EVENT_NAME } from "../src/page-indicator";

let outDir: string;
let runtimeJs: string;
let browser: Browser;

beforeAll(async () => {
  const root = resolve(import.meta.dirname, "..");
  outDir = mkdtempSync(join(tmpdir(), "loopin-runtime-"));
  await build({
    root,
    configFile: join(root, "vite.page-runtime.config.ts"),
    logLevel: "silent",
    build: { outDir, emptyOutDir: true, sourcemap: false },
  });
  runtimeJs = readFileSync(join(outDir, "page-runtime.js"), "utf8");
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  rmSync(outDir, { recursive: true, force: true });
});

describe("page runtime & on-page visual indicator", () => {
  it("keeps the overlay out of ARIA snapshots and document.body.innerText, glides on click, and detaches on Stop", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`
      <!doctype html>
      <html>
        <head><title>GitHub Settings</title></head>
        <body>
          <main>
            <h1>Fine-grained tokens</h1>
            <button id="gen" style="margin: 120px 0 0 180px; padding: 10px 16px;">Generate token</button>
            <p id="out"></p>
          </main>
          <script>
            document.getElementById("gen").addEventListener("click", () => {
              document.getElementById("out").textContent = "clicked!";
            });
          </script>
        </body>
      </html>
    `);

    // Capture closed shadow roots in the test harness only so we can locate the Stop button
    // and dispatch a real trusted Playwright mouse click on it.
    await page.evaluate(() => {
      const orig = Element.prototype.attachShadow;
      const roots = new WeakMap<Element, ShadowRoot>();
      (window as unknown as { __testShadowRoots: WeakMap<Element, ShadowRoot> }).__testShadowRoots =
        roots;
      Element.prototype.attachShadow = function (init: ShadowRootInit) {
        const sr = orig.call(this, init);
        roots.set(this, sr);
        return sr;
      };
    });

    await page.addScriptTag({ content: runtimeJs });

    // Install a listener for the Stop custom event (as the ISOLATED-world bridge does).
    await page.evaluate((eventName) => {
      const w = window as unknown as { __stoppedCount: number };
      w.__stoppedCount = 0;
      window.addEventListener(eventName, () => {
        w.__stoppedCount += 1;
      });
    }, STOP_EVENT_NAME);

    // 1. Snapshot creates the overlay on documentElement (outside body) without polluting YAML or innerText.
    const snap1 = await page.evaluate(() => window.__loopin!.snapshot(false, null, true));
    expect(snap1.ok).toBe(true);
    if (snap1.ok && snap1.result.type === "snapshot") {
      expect(snap1.result.yaml).toContain('button "Generate token"');
      expect(snap1.result.yaml).not.toContain("loopin");
      expect(snap1.result.yaml).not.toContain("Stop");
      expect(snap1.result.yaml).not.toContain("Reading page");
    }

    const bodyText = await page.evaluate(() => document.body.innerText);
    expect(bodyText).not.toContain("loopin");
    expect(bodyText).not.toContain("Stop");

    const hostInHtml = await page.evaluate(() => ({
      onHtml: Boolean(document.documentElement.querySelector(":scope > [data-loopin-overlay]")),
      inBody: Boolean(document.body.querySelector("[data-loopin-overlay]")),
      closedShadow:
        document.documentElement.querySelector(":scope > [data-loopin-overlay]")?.shadowRoot === null,
    }));
    expect(hostInHtml).toEqual({ onHtml: true, inBody: false, closedShadow: true });

    // 2. Clicking via ref animates cursor + triggers the real DOM button click.
    const refMatch =
      snap1.ok && snap1.result.type === "snapshot"
        ? /button "Generate token" \[ref=(e\d+)\]/.exec(snap1.result.yaml)
        : null;
    expect(refMatch?.[1]).toBeTruthy();

    const clickRes = await page.evaluate(
      (ref) => window.__loopin!.click(ref, false, 'Clicking "Generate token"'),
      refMatch![1]!,
    );
    expect(clickRes).toEqual({ ok: true });
    expect(await page.locator("#out").textContent()).toBe("clicked!");

    // 3. Re-snapshotting after mutation still excludes all overlay UI from ARIA output.
    const snap2 = await page.evaluate(() => window.__loopin!.snapshot(false, null, false));
    expect(snap2.ok).toBe(true);
    if (snap2.ok && snap2.result.type === "snapshot") {
      expect(snap2.result.yaml).toContain("clicked!");
      expect(snap2.result.yaml).not.toContain("loopin");
      expect(snap2.result.yaml).not.toContain("Stop");
    }

    // 4. Clicking the top bar's Stop button with a real trusted click removes the overlay and emits the stop event.
    const stopBox = await page.evaluate(() => {
      const host = document.documentElement.querySelector(":scope > [data-loopin-overlay]");
      const roots = (window as unknown as { __testShadowRoots: WeakMap<Element, ShadowRoot> })
        .__testShadowRoots;
      const sr = host ? roots.get(host) : undefined;
      const btn = sr?.querySelector<HTMLButtonElement>(".bar-stop");
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    expect(stopBox).not.toBeNull();
    await page.mouse.click(stopBox!.x, stopBox!.y);

    const afterStop = await page.evaluate(() => ({
      overlayPresent: Boolean(
        document.documentElement.querySelector(":scope > [data-loopin-overlay]"),
      ),
      stoppedCount: (window as unknown as { __stoppedCount: number }).__stoppedCount,
    }));
    expect(afterStop).toEqual({ overlayPresent: false, stoppedCount: 1 });

    await page.close();
  });

  it("stops describing a finished wait as in progress, and shows the agent's done summary", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`<!doctype html><html><body><p id="out">Loading</p></body></html>`);
    await page.evaluate(() => {
      const orig = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (init: ShadowRootInit) {
        const sr = orig.call(this, init);
        (window as unknown as { __overlayRoot: ShadowRoot }).__overlayRoot = sr;
        return sr;
      };
      setTimeout(() => {
        document.getElementById("out")!.textContent = "Ready";
      }, 300);
    });
    await page.addScriptTag({ content: runtimeJs });

    const overlayText = () =>
      page.evaluate(() => {
        const sr = (window as unknown as { __overlayRoot: ShadowRoot }).__overlayRoot;
        return {
          bar: sr.querySelector(".bar-status")?.textContent,
          pill: sr.querySelector(".pill-text")?.textContent,
          motion: sr.querySelector<HTMLElement>(".cursor-wrap")?.dataset.motion,
        };
      });

    const waiting = page.evaluate(() => window.__loopin!.waitFor(null, "Ready", null));
    await page.waitForTimeout(100);
    expect(await overlayText()).toEqual({
      bar: 'Waiting for "Ready"',
      pill: 'Waiting for "Ready"',
      motion: "busy",
    });

    expect(await waiting).toEqual({ ok: true });
    expect(await overlayText()).toEqual({ bar: "Viewed just now", pill: "Viewed just now", motion: "idle" });

    // When the agent says it is finished, the overlay shows its summary in green and stops working.
    expect(await page.evaluate(() => window.__loopin!.done("Ready to review"))).toEqual({ ok: true });
    expect(await overlayText()).toEqual({ bar: "✓ Ready to review", pill: "✓ Ready to review", motion: "done" });
    expect(
      await page.evaluate(() => {
        const sr = (window as unknown as { __overlayRoot: ShadowRoot }).__overlayRoot;
        return {
          kind: sr.querySelector<HTMLElement>(".root")?.dataset.kind,
          barKind: sr.querySelector<HTMLElement>(".top-bar")?.dataset.barKind,
          barActive: sr.querySelector<HTMLElement>(".top-bar")?.dataset.active,
        };
      }),
    ).toEqual({ kind: "done", barKind: "done", barActive: "false" });

    await page.close();
  });
});
