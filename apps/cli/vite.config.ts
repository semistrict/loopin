import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { defineConfig } from "vite";

const nodeBuiltins = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
];

export default defineConfig({
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "node22",
    sourcemap: true,
    lib: {
      entry: resolve(import.meta.dirname, "src/cli.ts"),
      formats: ["es"],
      fileName: () => "cli.js",
    },
    rollupOptions: {
      external: [
        ...nodeBuiltins,
        "@bouncer/client",
        "@bouncer/client/device",
        "@bouncer/client/token",
        "@modelcontextprotocol/sdk",
        /^@modelcontextprotocol\/sdk\//,
        "@noble/post-quantum",
        /^@noble\/post-quantum\//,
        "zod",
      ],
      output: {
        banner: "#!/usr/bin/env node",
      },
    },
  },
});
