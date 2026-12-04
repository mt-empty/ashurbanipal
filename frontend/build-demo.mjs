// Builds the GitHub Pages demo from frontend/src/demo/ into docs/demo/live/:
// dbviewer.html with a script in front of it that answers /api/* from PGlite
// (real Postgres in the browser), its worker, and PGlite's files. Never
// committed; pages.yml builds it at deploy time.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";

const dir = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const pglite = `${dir}node_modules/@electric-sql/pglite/dist`;

const pageScriptOptions = {
  absWorkingDir: dir.replace(/\/$/, ""),
  bundle: true,
  write: false,
  format: "iife",
  target: "es2022",
  minify: false,
  legalComments: "inline",
};

const dbviewer = readFileSync(`${dir}dbviewer.html`, "utf8");
const marker = "<head>";
const count = dbviewer.split(marker).length - 1;
if (count !== 1) {
  throw new Error(`expected exactly one ${marker} in dbviewer.html, found ${count}`);
}
// Installed first in <head> so it runs before dbviewer.html's deferred
// type="module" script.
// Function replacer, not a string one — a string replacement would have
// its own literal `$\`` sequences (in the script) misread as a $-pattern.
const withScript = (script) => dbviewer.replace(marker, () => `${marker}\n<script>\n${script.trimEnd()}\n</script>`);

const out = `${repoRoot}docs/demo/live`;
mkdirSync(out, { recursive: true });
const shim = await esbuild.build({ ...pageScriptOptions, entryPoints: [`${dir}src/demo/live/shim.ts`] });
writeFileSync(`${out}/index.html`, withScript(shim.outputFiles[0].text));
await esbuild.build({
  entryPoints: [`${dir}src/demo/live/worker.ts`],
  absWorkingDir: dir.replace(/\/$/, ""),
  outfile: `${out}/pglite-worker.js`,
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
  loader: { ".sql": "text" },
  // Emscripten's Node-only branch; never reached in a browser.
  external: ["node:*"],
  inject: [`${dir}src/demo/live/buffer-shim.ts`],
  logLevel: "warning",
});
copyFileSync(`${pglite}/pglite.wasm`, `${out}/pglite.wasm`);
copyFileSync(`${pglite}/initdb.wasm`, `${out}/initdb.wasm`);
writeFileSync(`${out}/pglite.data.gz`, gzipSync(readFileSync(`${pglite}/pglite.data`), { level: 9 }));
