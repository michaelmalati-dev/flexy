// Builds dist/index.html: the page with the ledger engine and the demo bundled
// in, as one self-contained file. node:crypto is swapped for a browser shim.
import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const result = await build({
  entryPoints: [join(here, "src/main.ts")],
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: true,
  write: false,
  alias: { "node:crypto": join(here, "src/crypto-shim.ts") },
});
const js = result.outputFiles[0].text.replaceAll("</script", "<\\/script");
const html = readFileSync(join(here, "index.html"), "utf8").replace("<script>/*BUNDLE*/</script>", () => `<script>${js}</script>`);
mkdirSync(join(here, "dist"), { recursive: true });
writeFileSync(join(here, "dist/index.html"), html);
console.log(`dist/index.html: ${(html.length / 1024).toFixed(0)} KB`);
