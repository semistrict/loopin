import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { defineConfig, type UserConfig } from "vite";

const nodeBuiltins = [...builtinModules, ...builtinModules.map((m) => `node:${m}`)];

/** Runtime dependencies the npm package installs next to `dist/cli.js`. */
const npmDependencies = [
  "@bouncer/client",
  "@bouncer/client/device",
  "@bouncer/client/token",
  "@modelcontextprotocol/sdk",
  /^@modelcontextprotocol\/sdk\//,
  "@noble/post-quantum",
  /^@noble\/post-quantum\//,
  "zod",
];

/**
 * The `loopin` executable (src/bin.ts) as one ES module.
 *
 * - `pnpm build`: `dist/cli.js`, the npm `bin`, importing its dependencies from node_modules.
 * - `pnpm build:sea` (scripts/build-sea.sh): `dist-sea/loopin.mjs` with every dependency bundled
 *   in, the source of the standalone binary Loopin.app ships.
 */
export function cliBuildConfig(target: "npm" | "sea"): UserConfig {
  const sea = target === "sea";
  return {
    build: {
      outDir: sea ? "dist-sea" : "dist",
      emptyOutDir: true,
      target: "node22",
      sourcemap: !sea,
      lib: {
        entry: resolve(import.meta.dirname, "src/bin.ts"),
        formats: ["es"],
        fileName: () => (sea ? "loopin.mjs" : "cli.js"),
      },
      rollupOptions: {
        external: sea ? nodeBuiltins : [...nodeBuiltins, ...npmDependencies],
        output: sea ? {} : { banner: "#!/usr/bin/env node" },
      },
    },
  };
}

export default defineConfig(cliBuildConfig("npm"));
