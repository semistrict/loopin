import type { PageScripting } from "../platform";
import { invokePageRuntime, isPageRuntimeCurrent } from "../page/page-functions";

/**
 * Runs `functionBody` in the page world of a tab's main frame as the body of an async function
 * whose parameters are the keys of `args` (WKWebView's `callAsyncJavaScript` contract), awaits it,
 * and resolves with its JSON result.
 */
export type EvaluateInPage = (
  tabId: number,
  functionBody: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export interface EvaluatePageScriptingOptions {
  evaluate: EvaluateInPage;
  /** Source of the built `page-runtime.js`, run as-is in the page world when a tab lacks it. */
  runtimeSource: string | (() => Promise<string>);
}

/** A function body that applies the self-contained page function `fn` to the `args` array. */
const callBody = (fn: (...args: never[]) => unknown): string => `return await (${fn.toString()})(...args);`;

/**
 * `PageScripting` for hosts whose primitive is evaluating a function body in a tab's page world.
 * Such hosts report the overlay's Stop event themselves (see `AgentChannel.onStopRequested`).
 */
export function createEvaluatePageScripting(options: EvaluatePageScriptingOptions): PageScripting {
  const { evaluate } = options;
  const runtimeSource = (): Promise<string> =>
    typeof options.runtimeSource === "string"
      ? Promise.resolve(options.runtimeSource)
      : options.runtimeSource();

  return {
    async ensureRuntime(tabId, version) {
      const current = await evaluate(tabId, callBody(isPageRuntimeCurrent), { args: [version] });
      if (current !== true) await evaluate(tabId, await runtimeSource(), {});
    },

    callRuntime(tabId, method, args, whenMissing) {
      return evaluate(tabId, callBody(invokePageRuntime), { args: [method, args, whenMissing] });
    },
  };
}
