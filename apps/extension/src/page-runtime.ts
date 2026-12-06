import type { CommandError, TabCommandResult } from "@loopin/protocol";
import { InjectedScript, type PlaywrightInjectedScriptInstance } from "virtual:playwright-injected-script";
import { evaluateJsInJs } from "./js-interpreter";
import { createPageIndicator, type IndicatorKind } from "./page-indicator";
import { PAGE_RUNTIME_VERSION } from "./runtime-version";
import { filterPlaywrightSnapshot } from "./snapshot-filter";

export type RuntimeActionResult<T = { ok: true }> = T | { ok: false; error: CommandError };

export interface LoopinPageRuntime {
  version: number;
  snapshot(
    onlyInteractive: boolean,
    includePatterns: string[] | null,
    showIndicator?: boolean,
  ): RuntimeActionResult<{ ok: true; result: TabCommandResult }>;
  click(ref: string, doubleClick: boolean, label?: string): Promise<RuntimeActionResult>;
  hover(ref: string, label?: string): Promise<RuntimeActionResult>;
  drag(startRef: string, endRef: string, label?: string): Promise<RuntimeActionResult>;
  selectOption(ref: string, values: string[], label?: string): Promise<RuntimeActionResult>;
  type(
    ref: string,
    text: string,
    submit: boolean,
    slowly: boolean,
    label?: string,
  ): Promise<RuntimeActionResult>;
  pressKey(key: string): Promise<RuntimeActionResult>;
  waitFor(timeSec: number | null, text: string | null, textGone: string | null): Promise<RuntimeActionResult>;
  historyNav(direction: "back" | "forward"): RuntimeActionResult;
  evaluate(
    fnSource: string,
    ref: string | null,
    label?: string,
  ): Promise<RuntimeActionResult<{ ok: true; valueJson: string }>>;
  indicate(kind: IndicatorKind, label: string): RuntimeActionResult;
  syncRecent(kind: IndicatorKind, at: number, label?: string): RuntimeActionResult;
  setOverlayHidden(hidden: boolean): RuntimeActionResult;
  destroyOverlay(): RuntimeActionResult;
}

declare global {
  interface Window {
    __loopin?: LoopinPageRuntime;
  }
}

function createRuntime(): LoopinPageRuntime {
  let injected: PlaywrightInjectedScriptInstance | null = null;
  let lastRefs = new Map<string, Element>();
  let stopGeneration = 0;

  const indicator = createPageIndicator(() => {
    stopGeneration += 1;
  });

  const getInjected = (): PlaywrightInjectedScriptInstance => {
    if (!injected) {
      injected = new InjectedScript(window, {
        isUnderTest: false,
        sdkLanguage: "javascript",
        testIdAttributeName: "data-testid",
        stableRafCount: 1,
        browserName: "chromium",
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
        glideMs: 170,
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
        glideMs: 170,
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
        glideMs: 155,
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
        glideMs: 155,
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
          glideMs: 120,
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
          glideMs: 110,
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

    indicate(kind, label) {
      indicator.showActivity({ kind, label });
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
