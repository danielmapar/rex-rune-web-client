#!/usr/bin/env node
// Scientific Headless Chromium Browser Engine Benchmark Runner.
// Uses ONE FRESH BrowserContext per engine per trial + warmup + strict 3-trial median
// (failing fast if any trial errors or produces inconsistent match counts).
// Reports VT parse time, render+rAF submission time, and WebGL2 1px readPixels raster-sync time separately.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const playwright = require("@playwright/test");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json",
};

function gzipSizeKiB(files) {
  let bytes = 0;
  for (const rel of files) {
    const p = path.join(ROOT, rel);
    if (fs.existsSync(p)) {
      bytes += gzipSync(fs.readFileSync(p), { level: 9 }).byteLength;
    }
  }
  return +(bytes / 1024).toFixed(1);
}

function strictMedian(values, label, { allowAllNull = false } = {}) {
  if (allowAllNull && values.every((v) => v === null || v === undefined)) return null;
  if (!values.length || !values.every((v) => typeof v === "number" && Number.isFinite(v))) {
    throw new Error(`Invalid/non-finite benchmark values for ${label}: ${JSON.stringify(values)}`);
  }
  const nums = [...values].sort((a, b) => a - b);
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : +((nums[mid - 1] + nums[mid]) / 2).toFixed(3);
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  const filePath = path.resolve(ROOT, "." + urlPath);
  if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const ext = path.extname(filePath);
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();

const browser = await playwright.chromium.launch({
  headless: true,
  args: [
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
  ],
});

const ENGINES = [
  "rex-webgl2",
  "rex-canvas2d",
  "xterm-dom",
  "xterm-webgl2",
  "ghostty-web",
  "restty",
];

const TRIALS = 3;

try {
  const results = [];
  for (const engineId of ENGINES) {
    const trials = [];
    for (let t = 0; t < TRIALS; t++) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await ctx.newPage();
      try {
        await page.goto(`http://127.0.0.1:${port}/benchmarks/bench.html`, { waitUntil: "networkidle" });
        const r = await page.evaluate((id) => window.__runSingleEngine(id), engineId);
        trials.push(r);
      } finally {
        await ctx.close();
      }
    }

    if (trials.length !== TRIALS) {
      throw new Error(`Engine ${engineId} completed ${trials.length}/${TRIALS} trials`);
    }
    const matchCounts = new Set(trials.map((x) => x.b3_matches));
    if (matchCounts.size !== 1) {
      throw new Error(`Engine ${engineId} produced inconsistent B3 match counts across trials: ${[...matchCounts].join(", ")}`);
    }

    const isRestty = engineId === "restty";
    const b1ParseMs = strictMedian(trials.map((x) => x.b1_parse_ms), `${engineId}.b1_parse_ms`, { allowAllNull: isRestty });
    const b1RenderRafMs = strictMedian(trials.map((x) => x.b1_render_raf_ms), `${engineId}.b1_render_raf_ms`, { allowAllNull: isRestty });
    const bytes10MiB = trials[0].b1_bytes || 10 * 1024 * 1024;
    results.push({
      engine: trials[0].engine,
      trials: TRIALS,
      initMs: strictMedian(trials.map((x) => x.initMs), `${engineId}.initMs`),
      b1_parse_ms: b1ParseMs,
      b1_parse_MiBps: b1ParseMs ? +((bytes10MiB / (1024 * 1024)) / (b1ParseMs / 1000)).toFixed(1) : null,
      b1_render_raf_ms: b1RenderRafMs,
      b1_render_raf_MiBps: b1RenderRafMs ? +((bytes10MiB / (1024 * 1024)) / (b1RenderRafMs / 1000)).toFixed(1) : null,
      b1_render_raf_MBps: b1RenderRafMs ? +((bytes10MiB / 1_000_000) / (b1RenderRafMs / 1000)).toFixed(1) : null,
      ...(trials[0].b1_async_queue_only_ms !== undefined
        ? { b1_async_queue_only_ms: strictMedian(trials.map((x) => x.b1_async_queue_only_ms), `${engineId}.b1_async_queue_only_ms`) }
        : {}),
      b2_submit_p50_ms: strictMedian(trials.map((x) => x.b2_submit_p50_ms), `${engineId}.b2_submit_p50_ms`, { allowAllNull: isRestty }),
      b2_submit_p99_ms: strictMedian(trials.map((x) => x.b2_submit_p99_ms), `${engineId}.b2_submit_p99_ms`, { allowAllNull: isRestty }),
      b2_raster_sync_p50_ms: strictMedian(trials.map((x) => x.b2_raster_sync_p50_ms), `${engineId}.b2_raster_sync_p50_ms`, { allowAllNull: engineId !== "rex-webgl2" }),
      b3_search50k_ms: strictMedian(trials.map((x) => x.b3_search50k_ms), `${engineId}.b3_search50k_ms`, { allowAllNull: isRestty }),
      b3_matches: trials[0].b3_matches,
      b4_4pane_total_ms: strictMedian(trials.map((x) => x.b4_4pane_total_ms), `${engineId}.b4_4pane_total_ms`, { allowAllNull: isRestty }),
      b4_4pane_p99_ms: strictMedian(trials.map((x) => x.b4_4pane_p99_ms), `${engineId}.b4_4pane_p99_ms`, { allowAllNull: isRestty }),
      b5_cjk_submit_p50_ms: strictMedian(trials.map((x) => x.b5_cjk_submit_p50_ms), `${engineId}.b5_cjk_submit_p50_ms`, { allowAllNull: isRestty }),
      b5_cjk_submit_p99_ms: strictMedian(trials.map((x) => x.b5_cjk_submit_p99_ms), `${engineId}.b5_cjk_submit_p99_ms`, { allowAllNull: isRestty }),
    });
  }

  const fCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const fPage = await fCtx.newPage();
  await fPage.goto(`http://127.0.0.1:${port}/benchmarks/bench.html`, { waitUntil: "networkidle" });
  const fuzzyRaw = await fPage.evaluate(() => window.__runFuzzyBench());
  await fCtx.close();
  const fuzzyJsMs = +strictMedian(fuzzyRaw.jsTimes, "fuzzy.jsTimes").toFixed(2);
  const fuzzyWasmMs = +strictMedian(fuzzyRaw.wasmTimes, "fuzzy.wasmTimes").toFixed(2);
  if (!Number.isInteger(fuzzyRaw.jsHits) || fuzzyRaw.jsHits !== fuzzyRaw.wasmHits) {
    throw new Error(`Invalid fuzzy benchmark output: ${JSON.stringify(fuzzyRaw)}`);
  }
  const fuzzy = {
    items: fuzzyRaw.items,
    jsMs: fuzzyJsMs,
    wasmMs: fuzzyWasmMs,
    jsHits: fuzzyRaw.jsHits,
    wasmHits: fuzzyRaw.wasmHits,
  };

  const bundleSizesKiB = {
    "rex_rune_wasm.wasm standalone": gzipSizeKiB([
      "target/wasm32-unknown-unknown/release/rex_rune_wasm.wasm",
    ]),
    "rex-rune-wasm engine (WebGL2: WASM + Bridge + WebGL2)": gzipSizeKiB([
      "target/wasm32-unknown-unknown/release/rex_rune_wasm.wasm",
      "web/src/wasm-bridge.js",
      "web/src/renderer-webgl2.js",
    ]),
    "rex-rune-wasm engine (Canvas2D fallback dependency set)": gzipSizeKiB([
      "target/wasm32-unknown-unknown/release/rex_rune_wasm.wasm",
      "web/src/wasm-bridge.js",
      "web/src/renderer-webgl2.js",
      "web/src/renderer-canvas2d.js",
    ]),
    "rex-rune-web-client full workspace (engine + UI + CSS + 18 themes)": gzipSizeKiB([
      "target/wasm32-unknown-unknown/release/rex_rune_wasm.wasm",
      "web/src/wasm-bridge.js",
      "web/src/renderer-webgl2.js",
      "web/src/renderer-canvas2d.js",
      "web/src/rex-schema.js",
      "web/src/protocol.js",
      "web/src/transport.js",
      "web/src/themes.js",
      "web/src/keymap.js",
      "web/src/rex-rune-client.js",
      "web/src/rex-rune.css",
      "web/src/ui/dom.js",
      "web/src/ui/context-menu.js",
      "web/src/ui/palette.js",
      "web/src/ui/activity.js",
      "web/src/ui/modals.js",
      "web/src/ui/workspace.js",
    ]),
    "xterm@6.0 DOM + Search + CSS (engine only)": gzipSizeKiB([
      "benchmarks/node_modules/@xterm/xterm/lib/xterm.mjs",
      "benchmarks/node_modules/@xterm/addon-search/lib/addon-search.mjs",
      "benchmarks/node_modules/@xterm/xterm/css/xterm.css",
    ]),
    "xterm@6.0 + WebGL2 + Search + CSS (engine only)": gzipSizeKiB([
      "benchmarks/node_modules/@xterm/xterm/lib/xterm.mjs",
      "benchmarks/node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs",
      "benchmarks/node_modules/@xterm/addon-search/lib/addon-search.mjs",
      "benchmarks/node_modules/@xterm/xterm/css/xterm.css",
    ]),
    "ghostty-web@0.4 (JS with embedded libghostty WASM, engine only)": gzipSizeKiB([
      "benchmarks/node_modules/ghostty-web/dist/ghostty-web.js",
    ]),
    "restty@0.3 (imported xterm.js + 4 transitive chunks, engine only)": gzipSizeKiB([
      "benchmarks/node_modules/restty/dist/xterm.js",
      "benchmarks/node_modules/restty/dist/chunk-j9571mfp.js",
      "benchmarks/node_modules/restty/dist/chunk-nf84cd60.js",
      "benchmarks/node_modules/restty/dist/chunk-6dxqza9q.js",
      "benchmarks/node_modules/restty/dist/chunk-qgrepr1y.js",
    ]),
  };

  const out = {
    timestamp: new Date().toISOString(),
    environment: "Headless Chromium (ANGLE SwiftShader software WebGL2)",
    methodology: "1 fresh Chromium BrowserContext per engine per trial, warmup + strict 3-trial median (failing fast on non-finite values or hit mismatches); B1 render+rAF and B4 queued bursts use symmetric end barriers, while B2/B5 report engine-native per-frame submit/callback APIs (with Rex WebGL2 1px SwiftShader readPixels reported separately)",
    browser: browser.version(),
    bundleSizesKiB,
    results,
    fuzzy,
  };
  fs.writeFileSync(path.join(ROOT, "benchmarks/results.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
} finally {
  await browser.close();
  server.close();
}
