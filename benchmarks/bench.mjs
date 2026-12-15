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

// A paired run uses the same harness and dependencies for both builds.
// Serve the previous renderer and WASM only for its isolated trial.
const baselineRoot = process.env.REX_BENCH_BASELINE && path.resolve(process.env.REX_BENCH_BASELINE);
let buildRoot = ROOT;
const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  const dir = urlPath.startsWith("/web/") || urlPath.startsWith("/target/") ? buildRoot : ROOT;
  const filePath = path.resolve(dir, "." + urlPath);
  if (!filePath.startsWith(dir + path.sep) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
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

const hardware = process.argv.includes("--chrome");
const browser = await playwright.chromium.launch(hardware ? {
  channel: "chrome", headless: true, args: ["--enable-gpu", "--use-gl=angle", "--use-angle=gl", "--ozone-platform=x11"],
} : {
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

const TRIALS = hardware ? 7 : 3;

function quartiles(rows, metrics) {
  return Object.fromEntries(metrics.map(key => {
    const values = rows.map(row => row[key]).sort((a, b) => a - b);
    return [key, [values[1], values[3], values[5]]];
  }));
}

async function runTrial(engineId, root) {
  buildRoot = root;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${port}/benchmarks/bench.html`, { waitUntil: "networkidle" });
    return await page.evaluate((id) => window.__runSingleEngine(id), engineId);
  } finally {
    await ctx.close();
    buildRoot = ROOT;
  }
}

try {
  const results = [];
  const comparison = [];
  const engines = hardware ? ["rex-canvas2d", "rex-webgl2"] : ENGINES;
  for (const engineId of engines) {
    const trials = [], prior = [];
    const compare = baselineRoot && engineId.startsWith("rex-");
    for (let t = 0; t < TRIALS; t++) {
      if (compare && t % 2 === 0) prior.push(await runTrial(engineId, baselineRoot));
      trials.push(await runTrial(engineId, ROOT));
      if (compare && t % 2 !== 0) prior.push(await runTrial(engineId, baselineRoot));
    }
    if (compare) {
      const metrics = ["b1_parse_ms", "b1_render_raf_ms", "b2_submit_p99_ms", "b3_search50k_ms",
        "b4_4pane_total_ms", "b5_cjk_submit_p50_ms", "b5_cjk_submit_p99_ms"];
      const median = rows => Object.fromEntries(metrics.map(key =>
        [key, strictMedian(rows.map(row => row[key]), key)]));
      if (prior.concat(trials).some(t => t.b3_matches !== 250)) throw new Error("Incomplete search");
      comparison.push({ engineId, baseline: median(prior), current: median(trials),
        ...(hardware ? { quartiles: { baseline: quartiles(prior, metrics), current: quartiles(trials, metrics) } } : {}) });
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

  // Include actual browser layout, independent WASM instances and output routing.
  const slotTimes = [], priorSlots = [];
  const compareSlots = baselineRoot && fs.existsSync(path.join(baselineRoot, "web/src/ui/slots.js"));
  async function slotTrial(root, times) {
    buildRoot = root;
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await ctx.newPage();
      await page.addInitScript(() => {
        localStorage.setItem("rex-rune-web.settings.v1", JSON.stringify({ renderer: "canvas2d", sidebarOpen: false }));
      });
      await page.goto(`http://127.0.0.1:${port}/web/standalone/index.html`);
      await page.waitForSelector(".rr-pane-canvas");
      await page.evaluate(() => {
        const app = window.__rexRuneApp;
        for (const target of ["builder-01", "workstation", "builder-01"]) app.slots.add(app, target);
      });
      await page.waitForFunction(() => document.querySelectorAll(".rr-slot .rr-pane-canvas").length === 4);
      times.push(await page.evaluate(async () => {
        const slots = window.__rexRuneApp.slots.items;
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const send = () => {
          for (const slot of slots) {
            const pane = slot.panes.get(slot.focusedBlockId);
            if (!pane.mounted || !pane.renderer?.ctx) throw new Error("Incomplete slot");
            slot._handlePtyOutput(pane.blockId, bytes);
          }
        };
        const bytes = new TextEncoder().encode("slot output\r\n".repeat(80));
        send();
        await frame();
        const start = performance.now();
        for (let i = 0; i < 100; i++) send();
        await frame();
        if (slots.some(slot => slot.panes.get(slot.focusedBlockId).dirty)) throw new Error("Slot did not paint");
        return performance.now() - start;
      }));
    } finally {
      await ctx.close();
      buildRoot = ROOT;
    }
  }
  for (let trial = 0; trial < TRIALS; trial++) {
    if (compareSlots && trial % 2 === 0) await slotTrial(baselineRoot, priorSlots);
    await slotTrial(ROOT, slotTimes);
    if (compareSlots && trial % 2 !== 0) await slotTrial(baselineRoot, priorSlots);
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
      "web/src/appearance.js",
      "web/src/renderer-webgl2.js",
    ]),
    "rex-rune-wasm engine (Canvas2D fallback dependency set)": gzipSizeKiB([
      "target/wasm32-unknown-unknown/release/rex_rune_wasm.wasm",
      "web/src/wasm-bridge.js",
      "web/src/appearance.js",
      "web/src/renderer-webgl2.js",
      "web/src/renderer-canvas2d.js",
    ]),
    "rex-rune-web-client full workspace (engine + UI + CSS + 18 themes)": gzipSizeKiB([
      ...Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, "dist/manifest.json"), "utf8")).files)
        .map(name => "dist/" + name),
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

  let renderer = "ANGLE SwiftShader software WebGL2";
  if (hardware) {
    const page = await browser.newPage();
    renderer = await page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl2");
      return gl.getParameter(gl.getExtension("WEBGL_debug_renderer_info").UNMASKED_RENDERER_WEBGL);
    });
    await page.close();
  }
  const out = {
    timestamp: new Date().toISOString(),
    environment: (hardware ? "Headless Chrome" : "Headless Chromium") + " (" + renderer + ")",
    methodology: "1 fresh Chromium BrowserContext per engine per trial, warmup + strict " + TRIALS + "-trial median (failing fast on non-finite values or hit mismatches); B1 render+rAF and B4 queued bursts use symmetric end barriers, while B2/B5 report engine-native per-frame submit/callback APIs (with Rex WebGL2 1px readPixels reported separately)",
    browser: browser.version(),
    ...(baselineRoot ? { comparison, baselineVersion: JSON.parse(fs.readFileSync(path.join(baselineRoot, "package.json"))).version } : {}),
    version: JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"))).version,
    bundleSizesKiB,
    workspace: { slots: 4, renderer: "canvas2d", bursts: 100, linesPerBurstPerSlot: 80, trials: TRIALS,
      ...(compareSlots ? { baselineMedianMs: strictMedian(priorSlots, "slots.baseline"), baselineSamplesMs: priorSlots, currentSamplesMs: slotTimes } : {}),
      outputThroughNextFrameMs: +strictMedian(slotTimes, "slots.outputThroughNextFrameMs").toFixed(2) },
    results,
    fuzzy,
  };
  fs.writeFileSync(path.join(ROOT, hardware ? "benchmarks/hardware.json" : "benchmarks/results.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
} finally {
  await browser.close();
  server.close();
}
