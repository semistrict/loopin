import type { CommandError, TabCommandResult } from "@loopin/protocol";
import { InjectedScript, type PlaywrightInjectedScriptInstance } from "virtual:playwright-injected-script";
import { evaluateJsInJs } from "./js-interpreter";
import { PAGE_RUNTIME_VERSION } from "./runtime-version";
import { filterPlaywrightSnapshot } from "./snapshot-filter";

export type RuntimeActionResult<T = { ok: true }> = T | { ok: false; error: CommandError };

export interface LoopinPageRuntime {
  version: number;
  snapshot(
    onlyInteractive: boolean,
    includePatterns: string[] | null,
  ): RuntimeActionResult<{ ok: true; result: TabCommandResult }>;
  click(ref: string, doubleClick: boolean): RuntimeActionResult;
  hover(ref: string): RuntimeActionResult;
  drag(startRef: string, endRef: string): RuntimeActionResult;
  selectOption(ref: string, values: string[]): RuntimeActionResult;
  type(ref: string, text: string, submit: boolean, slowly: boolean): RuntimeActionResult;
  pressKey(key: string): RuntimeActionResult;
  waitFor(timeSec: number | null, text: string | null, textGone: string | null): Promise<RuntimeActionResult>;
  historyNav(direction: "back" | "forward"): RuntimeActionResult;
  evaluate(
    fnSource: string,
    ref: string | null,
  ): Promise<RuntimeActionResult<{ ok: true; valueJson: string }>>;
}

declare global {
  interface Window {
    __loopin?: LoopinPageRuntime;
  }
}

function createRuntime(): LoopinPageRuntime {
  let injected: PlaywrightInjectedScriptInstance | null = null;
  let lastRefs = new Map<string, Element>();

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
    snapshot(onlyInteractive, includePatterns) {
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

    click(ref, doubleClick) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      target.focus({ preventScroll: true });
      target.click();
      if (doubleClick) {
        target.click();
        target.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      }
      return { ok: true };
    },

    hover(ref) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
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

    drag(startRef, endRef) {
      const start = resolveRef(startRef);
      if (!start) return notFound(startRef);
      const end = resolveRef(endRef);
      if (!end) return notFound(endRef);

      start.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const dataTransfer = new DataTransfer();
      start.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
      end.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      end.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer }));
      end.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }));
      end.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
      start.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer }));
      return { ok: true };
    },

    selectOption(ref, values) {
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

    type(ref, text, submit, slowly) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      target.focus({ preventScroll: true });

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
    },

    pressKey(key) {
      const active = (document.activeElement as HTMLElement | null) ?? document.body;
      const init: KeyboardEventInit = { key, bubbles: true, cancelable: true };
      active.dispatchEvent(new KeyboardEvent("keydown", init));
      active.dispatchEvent(new KeyboardEvent("keypress", init));
      active.dispatchEvent(new KeyboardEvent("keyup", init));
      return { ok: true };
    },

    async waitFor(timeSec, text, textGone) {
      if (timeSec !== null && timeSec > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, timeSec * 1_000)));
      }
      const deadline = Date.now() + 12_000;
      const bodyHas = (needle: string): boolean => (document.body?.innerText || "").includes(needle);

      if (textGone) {
        while (bodyHas(textGone)) {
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
    },

    historyNav(direction) {
      if (direction === "back") window.history.back();
      else window.history.forward();
      return { ok: true };
    },

    async evaluate(fnSource, ref) {
      let args: unknown[] = [];
      if (ref) {
        const target = resolveRef(ref);
        if (!target) return notFound(ref);
        args = [target];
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
      }
    },
  };
}

if (typeof window !== "undefined" && window.__loopin?.version !== PAGE_RUNTIME_VERSION) {
  window.__loopin = createRuntime();
}
