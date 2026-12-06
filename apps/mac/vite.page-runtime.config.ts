import { resolve } from "node:path";
import { pageRuntimeViteConfig } from "@loopin/browser-agent/vite";
import { defineConfig } from "vite";

/** `page-runtime.js` next to the pages, which the agent page fetches to inject into tabs. */
export default defineConfig(pageRuntimeViteConfig({ outDir: resolve(import.meta.dirname, "web/dist") }));
