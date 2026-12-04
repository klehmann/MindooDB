// Builds dist/browser/materialize-worker.mjs (package export
// "./materialize-worker") from src/browser/materializeWorker.ts: the
// materialization worker as a small ESM file, Automerge left as an import
// for the app's bundler. Run by `npm run build` after tsc.
import { build } from "esbuild";
import { statSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(root, "dist", "browser", "materialize-worker.mjs");

await build({
  entryPoints: [join(root, "src", "browser", "materializeWorker.ts")],
  outfile,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  external: ["@automerge/automerge", "@automerge/automerge/*"],
  legalComments: "none",
  logLevel: "warning",
});
console.log(`materialize-worker.mjs: ${(statSync(outfile).size / 1024).toFixed(0)} KB`);
