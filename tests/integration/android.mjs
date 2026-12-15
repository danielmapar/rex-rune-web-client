// Run with an isolated Android emulator and port forwarding. See RELEASE-COVERAGE.md.
// Uses the Android IME and browser visualViewport without overriding geometry.
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";

const origin = "http://127.0.0.1:19368";
const url = origin + "/web/standalone/index.html";
const files = new Map();
for (const name of ["index.html", "main.js", "standalone.css"]) {
  files.set("/web/standalone/" + name, "web/standalone/" + name);
}
const { files: assets } = JSON.parse(await readFile(new URL("../../dist/manifest.json", import.meta.url)));
for (const name of Object.keys(assets)) {
  if (!/^(ui\/)?[a-z0-9_.-]+$/i.test(name)) throw new Error("Unexpected file");
  const key = name.endsWith(".wasm") ? "/target/wasm32-unknown-unknown/release/" : "/web/src/";
  files.set(key + name, "dist/" + name);
}
const types = { html: "text/html", js: "text/javascript", css: "text/css", wasm: "application/wasm" };
const server = http.createServer(async (req, res) => {
  const file = files.get(req.url);
  if (!file) return res.writeHead(404).end();
  try {
    const bytes = await readFile(new URL("../../" + file, import.meta.url));
    res.writeHead(200, { "Content-Type": types[file.split(".").at(-1)], "Cache-Control": "no-store" });
    res.end(bytes);
  } catch { res.writeHead(500).end(); }
});

const browser = await chromium.connectOverCDP("http://127.0.0.1:19829", { noDefaults: true });
let page;
try {
  await new Promise((resolve, reject) => server.once("error", reject).listen(19368, "127.0.0.1", resolve));
  const context = browser.contexts()[0];
  page = await context.newPage();
  const client = await context.newCDPSession(page);
  const tap = async locator => {
    await locator.waitFor();
    const { x, y, width, height } = await locator.boundingBox();
    const point = { x: x + width / 2, y: y + height / 2 };
    await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  const snapshot = () => page.evaluate(() => {
    const app = window.__rexRuneApp;
    const slots = app.slots;
    const { top, bottom } = slots.frame.getBoundingClientRect();
    return {
      height: visualViewport.height, offsetTop: visualViewport.offsetTop, top, bottom,
      selected: slots.selected.selectedTargetId, open: slots.items.map(slot => slot.keyboardOpen),
      ime: document.activeElement === slots.selected.imeEl,
      bars: [...document.querySelectorAll(".rr-keybar")].filter(e => e.offsetHeight > 0).length,
      rows: app.panes.get(app.focusedBlockId).rows,
    };
  });
  await page.goto(url);
  await page.locator(".rr-pane-canvas").first().waitFor();
  await tap(page.locator('[data-rr-ctl="slot-menu"]'));
  await tap(page.locator('[data-ctx-action="slot.add"]').last());
  const builder = page.locator('[data-block-id="block:builder-01-1"] canvas');
  await builder.waitFor();
  // Wait for the initial terminal fit, then for the OS keyboard animation.
  await page.waitForTimeout(1500);
  const before = await snapshot();
  await tap(builder);
  await page.waitForFunction(() => window.__rexRuneApp.slots.selected.keyboardOpen);
  await page.waitForTimeout(1400);
  const after = await snapshot();
  assert.ok(after.height < before.height - 100);
  assert.ok(after.top >= after.offsetTop - 1 && after.bottom <= after.offsetTop + after.height + 1);
  assert.equal(before.rows, after.rows);
  assert.deepEqual(after.open, [false, true]);
  assert.ok(after.ime);
  assert.equal(after.bars, 1);
  await tap(page.locator(".rr-root").first().locator("canvas").first());
  await page.waitForFunction(() => window.__rexRuneApp.keyboardOpen);
  const switched = await snapshot();
  assert.deepEqual(switched.open, [true, false]);
  assert.ok(switched.ime);
  assert.equal(switched.bars, 1);
  await page.locator(".rr-pane-canvas").first().waitFor();
  await page.waitForTimeout(1000);
  const timing = await page.evaluate(async () => {
    const slot = window.__rexRuneApp.slots.selected;
    const pane = slot.panes.get(slot.focusedBlockId);
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const times = [];
    const bytes = new TextEncoder().encode("状態 正常 1234\r\n".repeat(8));
    for (let i = 0; i < 110; i++) {
      await frame();
      const start = performance.now();
      slot._handlePtyOutput(pane.blockId, bytes);
      slot.renderFrame();
      if (pane.dirty || !pane.mounted) throw new Error("Incomplete mobile frame");
      if (i >= 10) times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    return { engine: pane.renderer.gl ? "WebGL2" : "Canvas2D", cols: pane.cols, rows: pane.rows,
      frames: times.length, submitP50Ms: times[49], submitP99Ms: times[98] };
  });
  assert.equal(timing.frames, 100);
  // Inject only the trusted keymap. Drive touch and text through Chrome.
  await page.evaluate(async () => {
    const { parseConfig } = await import("/web/src/ui/config.js");
    const s = window.__rexRuneApp.slots.selected;
    s._updateSettings({ autocorrect: true });
    s.options.configTargets = [s.selectedTargetId];
    s.config.value = parseConfig({
      bindings: [
        { keys: ["ctrl+w"], action: "client.settings" },
        { keys: ["`", "x"], action: "client.mode.enter", args: { name: "jobs" } },
        { keys: ["ctrl+b", "x"], action: "client.mode.enter", args: { name: "jobs" } },
        { mode: "jobs", keys: ["r"], action: "client.mode.exit" },
      ],
      modes: [{ name: "jobs", exclusive: true }],
    });
    window.typed = [];
    s.transport.sendInput = (_, text) => { window.typed.push(text); return true; };
  });
  await tap(page.locator('[data-rr-kb="ctrl"]:visible'));
  for (const text of ["b", "x", "z"]) await client.send("Input.insertText", { text });
  assert.equal(await page.evaluate(() => window.__rexRuneApp.config.stack.at(-1)?.name), "jobs");
  for (const text of ["r", "`", "x"]) await client.send("Input.insertText", { text });
  assert.equal(await page.evaluate(() => window.__rexRuneApp.config.stack.at(-1)?.name), "jobs");
  for (const text of ["r", "q"]) await client.send("Input.insertText", { text });
  assert.deepEqual(await page.evaluate(() => window.typed), ["q"]);
  await page.evaluate(() => window.__rexRuneApp._updateSettings({ autocorrect: false }));
  console.log("PASS Android touch key sequence, exclusive mode and predictions");
  // Start a single fresh workspace for appearance and transfer checks.
  await page.reload();
  await page.locator(".rr-pane-canvas").first().waitFor();
  await page.keyboard.press("Control+,");
  await tap(page.getByRole("tab", { name: "Terminal", exact: true }));
  await page.getByLabel("Font weight", { exact: true }).selectOption("500");
  await page.getByLabel("Blink speed").selectOption("custom");
  await page.waitForFunction(() => {
    const slot = window.__rexRuneApp;
    const pane = slot.panes.get(slot.focusedBlockId);
    return pane.renderer.weight === 500 && pane.overlayActive && pane.cursorEl.hidden;
  });
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.keyboard.press("Control+Shift+p");
  await page.locator(".rr-palette-input").fill("Move tab to next session");
  await tap(page.locator(".rr-palette-row").first());
  await page.waitForFunction(() => window.__rexRuneApp.activeWindowId === "window:workstation-2");
  assert.equal(await page.evaluate(() => window.__rexRuneApp.transport._sessions()[1].windows.at(-1).window_id),
    "window:workstation-1");
  console.log("PASS Android live font, blinking cursor and adjacent tab transfer");
  console.log("PASS Android Chrome", browser.version(), { before, after, switched, timing });
} finally {
  await page?.close();
  await browser.close();
  server.close();
}
