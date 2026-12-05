import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

const VIRTUAL_ID = "virtual:playwright-injected-script";
const RESOLVED_VIRTUAL_ID = `\0${VIRTUAL_ID}`;

function extractPlaywrightInjectedScript(): string {
  const require = createRequire(import.meta.url);
  const pkgDir = dirname(require.resolve("playwright-core/package.json"));
  const coreBundlePath = resolve(pkgDir, "lib/coreBundle.js");
  const bundle = readFileSync(coreBundlePath, "utf8");
  const marker = "// packages/playwright-core/src/generated/injectedScriptSource.ts\n";
  const start = bundle.indexOf(marker);
  if (start < 0) {
    throw new Error("Could not find injectedScriptSource in playwright-core/lib/coreBundle.js");
  }
  const nextMarker = bundle.indexOf("\n// packages/", start + marker.length);
  const slice = nextMarker >= 0 ? bundle.slice(start, nextMarker) : bundle.slice(start);
  const eqIdx = slice.indexOf(" = '");
  const endIdx = slice.lastIndexOf("';\n");
  if (eqIdx < 0 || endIdx <= eqIdx) {
    throw new Error("Could not locate injectedScriptSource string literal in playwright-core");
  }
  const literal = slice.slice(eqIdx + 3, endIdx + 1);
  // Safe build-time parse of Playwright's own JS single-quoted string literal in node_modules
  return new Function(`return ${literal}`)() as string;
}

function playwrightInjectedScriptPlugin(): Plugin {
  let cachedModuleCode: string | null = null;

  return {
    name: "loopin-playwright-injected-script",
    resolveId(id) {
      if (id === VIRTUAL_ID) return RESOLVED_VIRTUAL_ID;
      return null;
    },
    load(id) {
      if (id !== RESOLVED_VIRTUAL_ID) return null;
      if (!cachedModuleCode) {
        const source = extractPlaywrightInjectedScript();
        cachedModuleCode = `
const __pwModule = { exports: {} };
(function(module, exports) {
${source}
})(__pwModule, __pwModule.exports);
const __rawInjectedScript = __pwModule.exports.InjectedScript;
export const InjectedScript =
  typeof __rawInjectedScript === "function" && !__rawInjectedScript.prototype
    ? __rawInjectedScript()
    : __rawInjectedScript;
`;
      }
      return cachedModuleCode;
    },
  };
}

export default defineConfig({
  publicDir: false,
  plugins: [playwrightInjectedScriptPlugin()],
  build: {
    outDir: "dist",
    emptyOutDir: false,
    target: "chrome120",
    sourcemap: false,
    lib: {
      entry: resolve(import.meta.dirname, "src/page-runtime.ts"),
      name: "__loopinPageRuntime",
      formats: ["iife"],
      fileName: () => "page-runtime.js",
    },
  },
});
