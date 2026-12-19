// Builds build/ynab-mcp.mjs: the server and every dependency in one file, so a
// deployment can install and checksum a single artifact and needs no npm.
//
//   npm ci --ignore-scripts && npm run bundle && sha256sum build/ynab-mcp.mjs

import { builtinModules } from "node:module";
import { build } from "esbuild";

const bareBuiltins = builtinModules.filter(
  (name) => !name.startsWith("_") && !name.startsWith("node:"),
);

await build({
  entryPoints: ["src/index.ts"],
  outfile: "build/ynab-mcp.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // Some dependencies import "crypto" rather than "node:crypto", which Deno
  // refuses to resolve.
  alias: Object.fromEntries(
    bareBuiltins.map((name) => [name, `node:${name}`]),
  ),
  // CommonJS dependencies call require(), which an ES module does not have.
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
});
