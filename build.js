// esbuild build script.
//
// Produces an unpacked `dist/` folder loadable via chrome://extensions ->
// Load unpacked (spec §13).
//
// Bundles four separate entry points (background service worker, popup,
// offscreen orchestrator, mux worker) since each runs in a different
// execution context and must not share globals. Static assets (manifest,
// HTML/CSS, icons) are copied as-is. The vendored libav.js build is copied
// verbatim — NOT bundled/inlined — because it manages its own .wasm fetch
// relative to its own file location at runtime (spec §10.3, §13).

import { build, context } from "esbuild";
import { cp, mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, "dist");
const watch = process.argv.includes("--watch");

const entryPoints = {
  background: "src/background.ts",
  "popup/popup": "src/popup/popup.ts",
  "offscreen/orchestrator": "src/offscreen/orchestrator.ts",
  "workers/mux-worker": "src/workers/mux-worker.ts",
};

async function copyStaticAssets() {
  const copies = [
    ["manifest.json", "manifest.json"],
    ["src/popup/popup.html", "popup/popup.html"],
    ["src/popup/popup.css", "popup/popup.css"],
    ["src/offscreen/offscreen.html", "offscreen/offscreen.html"],
    ["icons", "icons"],
    // Vendored libav.js build (spec §10.2/§13): pre-populated in
    // /vendor/libav by `npm run vendor:libav` (copies from
    // node_modules/@libav.js/variant-default-cli/dist). Copied verbatim —
    // never bundled — because it manages its own .wasm fetch relative to
    // its own file location at runtime.
    ["vendor/libav", "vendor/libav"],
    ["LICENSE-libav.js", "LICENSE-libav.js"],
  ];

  for (const [from, to] of copies) {
    const src = path.join(__dirname, from);
    const dest = path.join(OUT_DIR, to);
    if (!existsSync(src)) {
      console.warn(`[build] skipping missing asset: ${from}`);
      continue;
    }
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(src, dest, { recursive: true });
  }
}

async function run() {
  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });

  const buildOptions = {
    entryPoints,
    entryNames: "[dir]/[name]",
    outdir: OUT_DIR,
    bundle: true,
    format: "esm",
    target: "chrome116",
    platform: "browser",
    sourcemap: true,
    minify: false,
    logLevel: "info",
    // The vendored libav.js file is dynamically imported from mux-worker.ts
    // via a relative path into /vendor/libav — mark it external so esbuild
    // doesn't try to parse/bundle a large prebuilt third-party artifact.
    external: ["*/vendor/libav/libav.mjs"],
  };

  if (watch) {
    const ctx = await context(buildOptions);
    await ctx.watch();
    await copyStaticAssets();
    console.log("[build] watching for changes...");
  } else {
    await build(buildOptions);
    await copyStaticAssets();
    console.log(`[build] done -> ${path.relative(__dirname, OUT_DIR)}`);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
