// Copies the built @libav.js/variant-webcodecs assets from node_modules
// into /vendor/libav, normalizing the entry point to libav.mjs so
// mux-worker.ts's import path stays stable across version bumps.
//
// Run via `npm run vendor:libav` after `npm install` or after bumping the
// @libav.js/variant-webcodecs version in package.json. See mux-worker.ts's
// header comment for why this variant (not a "-cli" variant) is used, and
// src/lib/ts-demuxer.ts for the MPEG-TS handling this variant doesn't cover.

import { cp, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const distDir = path.join(root, "node_modules/@libav.js/variant-webcodecs/dist");
const vendorDir = path.join(root, "vendor/libav");
const ENTRY_POINT_BASENAME = "libav-webcodecs";

async function main() {
  await rm(vendorDir, { recursive: true, force: true });
  await mkdir(vendorDir, { recursive: true });

  const files = await readdir(distDir);

  // Copy every non-threaded wasm asset (the .thr.* files require
  // cross-origin isolation headers we can't guarantee inside an extension
  // page context, so we deliberately don't ship them) plus the top-level
  // .mjs loader, which we rename to a stable libav.mjs entry point.
  for (const file of files) {
    if (file.includes(".thr.")) continue;
    if (file.endsWith(".asm.js") || file.endsWith(".asm.mjs")) continue; // wasm-only build target
    if (file === `${ENTRY_POINT_BASENAME}.js` || file === `${ENTRY_POINT_BASENAME}.mjs`) continue; // unversioned duplicate of the entry point below
    if (file.endsWith(".d.ts")) continue; // dev-time only, not needed at runtime

    const src = path.join(distDir, file);
    await cp(src, path.join(vendorDir, file));
  }

  // Stable, version-independent entry point that mux-worker.ts imports.
  await cp(
    path.join(distDir, `${ENTRY_POINT_BASENAME}.mjs`),
    path.join(vendorDir, "libav.mjs"),
  );

  console.log(`[vendor:libav] copied libav.js build from ${path.relative(root, distDir)} -> vendor/libav/`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
