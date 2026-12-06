/**
 * Contract between the agent core and the in-page runtime (`page-runtime.js`), which installs
 * itself as `window.__loopin` in a tab's page world.
 */
import type { CommandError, TabCommandResult } from "@loopin/protocol";
import type { ActivityKind } from "../state/activity";

/** Bump whenever {@link LoopinPageRuntime} changes, so stale runtimes in open tabs get replaced. */
export const PAGE_RUNTIME_VERSION = 6;

/**
 * DOM event the runtime dispatches on `window` when the user presses Stop in the page overlay.
 * The host observes it from a world the page cannot reach and raises `AgentChannel.onStopRequested`.
 */
export const STOP_EVENT_NAME = "__loopin_user_stop__";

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
  indicate(kind: ActivityKind, label: string): RuntimeActionResult;
  /** The agent says it has finished: shows its summary with a green check until the next command. */
  done(label: string): RuntimeActionResult;
  syncRecent(kind: ActivityKind, at: number, label?: string): RuntimeActionResult;
  setOverlayHidden(hidden: boolean): RuntimeActionResult;
  destroyOverlay(): RuntimeActionResult;
}

export type PageRuntimeMethod = Exclude<keyof LoopinPageRuntime, "version">;

declare global {
  interface Window {
    __loopin?: LoopinPageRuntime;
  }
}
