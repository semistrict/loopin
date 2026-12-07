import type { CommandError } from "@loopin/protocol";
import { InjectedScript, type PlaywrightInjectedScriptInstance } from "virtual:playwright-injected-script";
import type { TabSharingModel } from "../platform";
import { evaluateJsInJs } from "./js-interpreter";
import { createPageIndicator } from "./page-indicator";
import { PAGE_RUNTIME_VERSION, type LoopinPageRuntime } from "./runtime-api";
import { filterPlaywrightSnapshot } from "./snapshot-filter";

/**
 * The engine this runtime runs in, for the Playwright injected script's engine-specific
 * workarounds (e.g. WebKit list-box `<option>` visibility). Chromium is the only engine that
 * reports a `Chrome/` token alongside `AppleWebKit/`; Safari and WKWebView report neither
 * `Chrome/` nor `Firefox/`.
 */
/** The host's `BrowserPlatform.tabSharing`, fixed by the page-runtime build (`pageRuntimeViteConfig`). */
declare const __LOOPIN_TAB_SHARING__: TabSharingModel;

function detectEngine(): "chromium" | "webkit" | "firefox" {
  const ua = navigator.userAgent;
  if (ua.includes("Firefox/")) return "firefox";
  if (ua.includes("AppleWebKit/") && !/(Chrome|Chromium|CriOS|Edg)\//.test(ua)) return "webkit";
  return "chromium";
}

/** A rectangle in the layout viewport's coordinates (those of `getBoundingClientRect`), in CSS px. */
interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const intersect = (a: Box, b: Box): Box => ({
  left: Math.max(a.left, b.left),
  top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right),
  bottom: Math.min(a.bottom, b.bottom),
});

/** The part of the page on screen: the visual viewport, which pinch zoom shrinks and pans. */
function visibleArea(): Box {
  const visual = window.visualViewport;
  if (!visual) return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  return {
    left: visual.offsetLeft,
    top: visual.offsetTop,
    right: visual.offsetLeft + visual.width,
    bottom: visual.offsetTop + visual.height,
  };
}

/** An element's parent in the flat tree: through slots and out of shadow roots. */
function flatTreeParent(element: Element): Element | null {
  if (element.assignedSlot) return element.assignedSlot;
  if (element.parentElement) return element.parentElement;
  const root = element.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

/**
 * The padding boxes of the ancestors whose overflow clips `element` (scroll panes, `overflow:
 * hidden` cards), innermost first. Ancestors an absolutely positioned element escapes (those
 * below its containing block) do not clip it, nor does any ancestor clip a fixed element. The
 * root and body are left to the viewport.
 */
function clippingBoxes(element: Element): Box[] {
  const boxes: Box[] = [];
  let position = getComputedStyle(element).position;
  for (let node = flatTreeParent(element); node; node = flatTreeParent(node)) {
    if (position === "fixed" || node === document.documentElement || node === document.body) break;
    const style = getComputedStyle(node);
    const containsPositioned = position !== "absolute" || style.position !== "static";
    if (!containsPositioned) continue;
    position = style.position;
    if (style.display === "inline" || (style.overflowX === "visible" && style.overflowY === "visible")) continue;
    // client* sizes ignore CSS transforms, while the bounding rect has them: scale the padding
    // box by how much the border box was scaled, so a `scale(0.5)` pane clips at its visible edge.
    const rect = node.getBoundingClientRect();
    const layoutWidth = node instanceof HTMLElement ? node.offsetWidth : rect.width;
    const layoutHeight = node instanceof HTMLElement ? node.offsetHeight : rect.height;
    const scaleX = layoutWidth > 0 ? rect.width / layoutWidth : 1;
    const scaleY = layoutHeight > 0 ? rect.height / layoutHeight : 1;
    const left = rect.left + node.clientLeft * scaleX;
    const top = rect.top + node.clientTop * scaleY;
    boxes.push({ left, top, right: left + node.clientWidth * scaleX, bottom: top + node.clientHeight * scaleY });
  }
  return boxes;
}

/** Resolves once `count` frames have rendered, or after a short while in pages that render none. */
function framesRendered(count: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 100);
    const next = (left: number) =>
      requestAnimationFrame(() => {
        if (left > 1) next(left - 1);
        else {
          clearTimeout(timer);
          resolve();
        }
      });
    next(count);
  });
}

function createRuntime(): LoopinPageRuntime {
  let injected: PlaywrightInjectedScriptInstance | null = null;
  let lastRefs = new Map<string, Element>();
  let stopGeneration = 0;

  // Only where the user picks the tabs to share can they stop sharing one from the page.
  const indicator = createPageIndicator(
    __LOOPIN_TAB_SHARING__ === "chosen"
      ? () => {
          stopGeneration += 1;
        }
      : undefined,
  );

  const getInjected = (): PlaywrightInjectedScriptInstance => {
    if (!injected) {
      injected = new InjectedScript(window, {
        isUnderTest: false,
        sdkLanguage: "javascript",
        testIdAttributeName: "data-testid",
        stableRafCount: 1,
        browserName: detectEngine(),
        customEngines: [],
      });
    }
    return injected;
  };

  const resolveRef = (ref: string): HTMLElement | null => {
    const el = lastRefs.get(ref);
    if (!el || !el.isConnected) return null;
    return el as HTMLElement;
  };

  const notFound = (ref: string): { ok: false; error: CommandError } => ({
    ok: false,
    error: {
      code: "ELEMENT_NOT_FOUND",
      message: `Ref "${ref}" not found or detached from page. Capture a fresh browser_snapshot first.`,
    },
  });

  return {
    version: PAGE_RUNTIME_VERSION,
    snapshot(onlyInteractive, includePatterns, showIndicator = true) {
      const { ariaSnapshot, refs } = getInjected().ariaSnapshotForRecorder();
      const nextRefs = new Map<string, Element>();
      for (const [k, v] of refs.entries()) {
        if (typeof v === "string" && k instanceof Element) {
          nextRefs.set(v, k);
        } else if (typeof k === "string" && (v as unknown) instanceof Element) {
          nextRefs.set(k, v as unknown as Element);
        }
      }
      lastRefs = nextRefs;
      const filtered = filterPlaywrightSnapshot(ariaSnapshot, {
        onlyInteractive,
        includePatterns: includePatterns ?? undefined,
      });
      if (showIndicator) {
        indicator.showActivity({ kind: "query", label: "Reading page" });
      }
      return {
        ok: true,
        result: {
          type: "snapshot",
          url: window.location.href,
          title: document.title,
          yaml: filtered || "- document: (empty)",
        },
      };
    },

    async click(ref, doubleClick, label) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      await indicator.pointAt(target, {
        kind: "mutation",
        label: label || (doubleClick ? "Double-clicking" : "Clicking"),
        ripple: doubleClick ? "double" : "single",
      });
      target.focus({ preventScroll: true });
      target.click();
      if (doubleClick) {
        target.click();
        target.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      }
      return { ok: true };
    },

    async hover(ref, label) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      await indicator.pointAt(target, {
        kind: "query",
        label: label || "Hovering",
      });
      const rect = target.getBoundingClientRect();
      const init: MouseEventInit = {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      };
      target.dispatchEvent(new PointerEvent("pointerover", init));
      target.dispatchEvent(new PointerEvent("pointerenter", { ...init, bubbles: false }));
      target.dispatchEvent(new MouseEvent("mouseover", init));
      target.dispatchEvent(new MouseEvent("mouseenter", { ...init, bubbles: false }));
      target.dispatchEvent(new MouseEvent("mousemove", init));
      return { ok: true };
    },

    async drag(startRef, endRef, label) {
      const start = resolveRef(startRef);
      if (!start) return notFound(startRef);
      const end = resolveRef(endRef);
      if (!end) return notFound(endRef);

      start.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      await indicator.dragBetween(start, end, label || "Dragging");
      const dataTransfer = new DataTransfer();
      start.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
      end.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      end.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer }));
      end.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }));
      end.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
      start.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer }));
      return { ok: true };
    },

    async selectOption(ref, values, label) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      if (!(target instanceof HTMLSelectElement)) {
        return {
          ok: false,
          error: {
            code: "EXECUTION_FAILED",
            message: `Ref "${ref}" is <${target.tagName.toLowerCase()}>, not a <select> dropdown.`,
          },
        };
      }
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      await indicator.pointAt(target, {
        kind: "mutation",
        label: label || "Selecting option",
      });
      const wanted = new Set(values);
      let matched = 0;
      let firstMatchedValue: string | null = null;
      for (const opt of Array.from(target.options)) {
        const shouldSelect = wanted.has(opt.value) || wanted.has(opt.text.trim());
        opt.selected = shouldSelect;
        if (shouldSelect) {
          if (firstMatchedValue === null) firstMatchedValue = opt.value;
          matched += 1;
        }
      }
      if (matched === 0 && values.length > 0) {
        return {
          ok: false,
          error: {
            code: "ELEMENT_NOT_FOUND",
            message: `No option matching [${values.join(", ")}] found in dropdown "${ref}".`,
          },
        };
      }
      if (!target.multiple && firstMatchedValue !== null) {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
        if (setter) setter.call(target, firstMatchedValue);
        else target.value = firstMatchedValue;
      }
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    },

    async type(ref, text, submit, slowly, label) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      await indicator.pointAt(target, {
        kind: "mutation",
        label: label || "Typing",
        keepActive: slowly,
      });
      target.focus({ preventScroll: true });

      try {
        const setNativeValue = (el: HTMLInputElement | HTMLTextAreaElement, val: string): void => {
          const proto =
            el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(el, val);
          else el.value = val;
        };

        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
          if (slowly) {
            let current = target.value;
            for (const ch of text) {
              target.dispatchEvent(new KeyboardEvent("keydown", { key: ch, bubbles: true, cancelable: true }));
              current += ch;
              setNativeValue(target, current);
              target.dispatchEvent(new InputEvent("input", { bubbles: true, data: ch }));
              target.dispatchEvent(new KeyboardEvent("keyup", { key: ch, bubbles: true, cancelable: true }));
            }
          } else {
            setNativeValue(target, text);
            target.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
          }
          target.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (target.isContentEditable) {
          target.textContent = slowly ? `${target.textContent ?? ""}${text}` : text;
          target.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
        } else {
          return {
            ok: false,
            error: {
              code: "EXECUTION_FAILED",
              message: `Ref "${ref}" (<${target.tagName.toLowerCase()}>) is not editable.`,
            },
          };
        }

        if (submit) {
          target.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }),
          );
          target.dispatchEvent(
            new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }),
          );
          if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.form) {
            if (typeof target.form.requestSubmit === "function") target.form.requestSubmit();
            else target.form.submit();
          }
        }
        return { ok: true };
      } finally {
        if (slowly) indicator.finishActivity();
      }
    },

    async pressKey(key) {
      const active = (document.activeElement as HTMLElement | null) ?? document.body;
      if (active && active !== document.body) {
        await indicator.pointAt(active, {
          kind: "mutation",
          label: `Pressing ${key}`,
        });
      } else {
        indicator.showActivity({ kind: "mutation", label: `Pressing ${key}` });
      }
      const init: KeyboardEventInit = { key, bubbles: true, cancelable: true };
      active.dispatchEvent(new KeyboardEvent("keydown", init));
      active.dispatchEvent(new KeyboardEvent("keypress", init));
      active.dispatchEvent(new KeyboardEvent("keyup", init));
      return { ok: true };
    },

    async waitFor(timeSec, text, textGone) {
      const startGen = stopGeneration;
      const waitLabel = text
        ? `Waiting for "${text.slice(0, 18)}${text.length > 18 ? "…" : ""}"`
        : textGone
          ? "Waiting for text to clear"
          : "Waiting…";
      indicator.showActivity({ kind: "query", label: waitLabel, keepActive: true });

      const stoppedError = (): { ok: false; error: CommandError } => ({
        ok: false,
        error: {
          code: "TAB_NOT_FOUND",
          message: "User stopped sharing this tab.",
        },
      });

      try {
        if (timeSec !== null && timeSec > 0) {
          const endAt = Date.now() + Math.min(30_000, timeSec * 1_000);
          while (Date.now() < endAt) {
            if (stopGeneration !== startGen) return stoppedError();
            await new Promise((resolve) => setTimeout(resolve, Math.min(150, endAt - Date.now())));
          }
        }
        const deadline = Date.now() + 12_000;
        const bodyHas = (needle: string): boolean => (document.body?.innerText || "").includes(needle);

        if (textGone) {
          while (bodyHas(textGone)) {
            if (stopGeneration !== startGen) return stoppedError();
            if (Date.now() > deadline) {
              return {
                ok: false,
                error: {
                  code: "COMMAND_TIMEOUT",
                  message: `Timed out waiting for text to disappear: "${textGone}"`,
                },
              };
            }
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
        }

        if (text) {
          while (!bodyHas(text)) {
            if (stopGeneration !== startGen) return stoppedError();
            if (Date.now() > deadline) {
              return {
                ok: false,
                error: {
                  code: "COMMAND_TIMEOUT",
                  message: `Timed out waiting for text to appear: "${text}"`,
                },
              };
            }
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
        }

        return { ok: true };
      } finally {
        if (stopGeneration === startGen) {
          indicator.finishActivity();
        }
      }
    },

    historyNav(direction) {
      indicator.showActivity({
        kind: "mutation",
        label: direction === "back" ? "Going back" : "Going forward",
      });
      if (direction === "back") window.history.back();
      else window.history.forward();
      return { ok: true };
    },

    async evaluate(fnSource, ref, label) {
      let args: unknown[] = [];
      let target: HTMLElement | null = null;
      if (ref) {
        target = resolveRef(ref);
        if (!target) return notFound(ref);
        args = [target];
      }

      if (target) {
        await indicator.pointAt(target, {
          kind: "mutation",
          label: label || "Running script",
          keepActive: true,
        });
      } else {
        indicator.showActivity({
          kind: "mutation",
          label: label || "Running script",
          keepActive: true,
        });
      }

      try {
        const result = await evaluateJsInJs(
          fnSource,
          args,
          window as unknown as Record<string, unknown>,
        );
        let valueJson: string;
        if (result === undefined) {
          valueJson = "undefined";
        } else {
          try {
            valueJson = JSON.stringify(result, null, 2) ?? "undefined";
          } catch {
            valueJson = String(result);
          }
        }
        return { ok: true, valueJson };
      } catch (err) {
        return {
          ok: false,
          error: {
            code: "EVAL_ERROR",
            message: err instanceof Error ? err.message : String(err),
          },
        };
      } finally {
        indicator.finishActivity();
      }
    },

    async prepareElementCapture(ref) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      // Center an element that fits on screen; otherwise show as much of it as fits, from its start.
      const before = target.getBoundingClientRect();
      const fits = visibleArea();
      target.scrollIntoView({
        block: before.height <= fits.bottom - fits.top ? "center" : "start",
        inline: before.width <= fits.right - fits.left ? "center" : "start",
        behavior: "instant",
      });
      // Scroll handlers run on the next frame and may move the element (a header that collapses).
      await framesRendered(2);

      const rect = target.getBoundingClientRect();
      let visible: Box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      for (const box of [visibleArea(), ...clippingBoxes(target)]) visible = intersect(visible, box);
      if (visible.right - visible.left < 1 || visible.bottom - visible.top < 1) {
        return {
          ok: false,
          error: {
            code: "EXECUTION_FAILED",
            message: `Ref "${ref}" (<${target.tagName.toLowerCase()}>) has no visible area to capture.`,
          },
        };
      }
      // A capture shows the visual viewport: under pinch zoom, a panned part of the layout viewport.
      const visual = window.visualViewport;
      const scale = visual?.scale ?? 1;
      const origin = { x: visual?.offsetLeft ?? 0, y: visual?.offsetTop ?? 0 };
      return {
        ok: true,
        capture: {
          clip: {
            x: visible.left - origin.x,
            y: visible.top - origin.y,
            width: visible.right - visible.left,
            height: visible.bottom - visible.top,
          },
          viewport: { width: window.innerWidth / scale, height: window.innerHeight / scale },
          truncated:
            visible.left > rect.left ||
            visible.top > rect.top ||
            visible.right < rect.right ||
            visible.bottom < rect.bottom,
        },
      };
    },

    indicate(kind, label) {
      indicator.showActivity({ kind, label });
      return { ok: true };
    },

    done(label) {
      indicator.markDone(label);
      return { ok: true };
    },

    syncRecent(kind, at, label) {
      indicator.syncRecent({ kind, at, label });
      return { ok: true };
    },

    setOverlayHidden(hidden) {
      indicator.setHidden(hidden);
      return { ok: true };
    },

    destroyOverlay() {
      stopGeneration += 1;
      indicator.destroy();
      return { ok: true };
    },
  };
}

if (typeof window !== "undefined" && window.__loopin?.version !== PAGE_RUNTIME_VERSION) {
  window.__loopin = createRuntime();
}
