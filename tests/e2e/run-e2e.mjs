#!/usr/bin/env node
// Comprehensive Headless Chromium E2E + axe-core Accessibility Suite for rex-rune-web-client.
// Exercises browser workflows and regression guards end-to-end.

import { discoverTargets } from "../../scripts/gateway-targets.mjs";
import { exerciseGatewaySlots } from "./gateway-slots.mjs";
import { releaseWorkflows } from "./release.mjs";
import { exerciseWorkspace } from "./workspace.mjs";
import { exerciseKeyboard } from "./keyboard.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const playwright = require("@playwright/test");
const axeSource = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json",
};

const connections = [];
const probes = [];
const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  if (urlPath === "/__e2e__/axe.min.js") {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
    res.end(axeSource);
    return;
  }
  if (urlPath === "/slots/targets") {
    const targets = await discoverTargets([
      { id: "drv-1", label: "Driver" }, { id: "relay", Tags: ["tag:mullvad-exit-node"] },
      { id: "drv-2", label: "Builder" },
    ], async target => { probes.push(target.id); return true; });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ targets }));
    return;
  }
  if (urlPath === "/custom/targets") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ targets: [{ id: "drv-1", label: "Driver", available: true }] }));
    return;
  }
  const filePath = path.resolve(ROOT, "." + urlPath);
  if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
});

// Minimal RFC 6455 localhost gateway WebSocket for E2E #10 verifying real GatewayRexTransport
// + authentic Rex 1.0.1 `rex.event -> session_event -> block_event` (`{ block_id, creator_name, name, payload }`).
const gwOpenedUrls = [];
const gwSockets = new Set();
function wsSendText(socket, obj) {
  const data = Buffer.from(JSON.stringify(obj), "utf8");
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else {
    header = Buffer.from([0x81, 126, (len >> 8) & 0xff, len & 0xff]);
  }
  socket.write(Buffer.concat([header, data]));
}
server.on("upgrade", (req, socket) => {
  gwOpenedUrls.push(req.url || "");
  gwSockets.add(socket);
  const connection = { socket, url: req.url, closed: false, messages: [] };
  if (req.url.startsWith("/slots/ws?")) connections.push(connection);
  socket.on("error", () => socket.destroy());
  socket.on("close", () => { connection.closed = true; });
  socket.on("close", () => gwSockets.delete(socket));
  const key = req.headers["sec-websocket-key"] || "";
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  wsSendText(socket, { type: "ready", server: { client_id: "client:e2e", rex_version: "1.0.1", api_revision: 31 } });

  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        return;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      const raw = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need));
      buf = buf.subarray(need);
      if (mask) for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i & 3];
      if (opcode === 8) { socket.end(); return; }
      if (opcode !== 1) continue;
      let msg;
      try { msg = JSON.parse(raw.toString("utf8")); } catch { continue; }
      connection.messages.push(msg);
      if (msg.type === "subscribe" && connection.url.startsWith("/slots/")) {
        for (const block_id of msg.blocks) wsSendText(socket, { type: "block.hydrated", block_id, sub_gen: msg.sub_gens[block_id] });
      }
      if (msg.type === "rpc") {
        if (msg.method === "client.keymap") {
          const local = connection.url.endsWith("drv-1");
          const bindings = local ? [
            { keys: ["ctrl+j"], action: "client.mode.enter", args: { name: "jobs", once: true } },
            { keys: ["r"], mode: "jobs", action: "check" },
            { keys: ["ctrl+h"], action: "client.key.forward" },
            { keys: ["ctrl+b", "x"], action: "client.settings" },
            { keys: ["ctrl+g"], action: "client.settings" },
            { keys: ["super+c"], action: "client.settings" },
            { keys: ["shift+ctrl+1"], action: "client.settings" },
          ] : [{ keys: ["ctrl+j"], action: "client.settings", source: "this computer" }];
          wsSendText(socket, { type: "rpc_result", id: msg.id, ok: true, payload: {
            bindings: bindings.concat(msg.payload.defaults[0].bindings.map(b => ({ ...b, source: "web-defaults" }))),
            config: { path: local ? "/local/init.lua" : "/remote/init.lua" },
            actions: [{ kind: "lua", name: "check", title: "Check build" }],
            modes: local ? [{ name: "jobs", exclusive: true }] : [],
          } });
        } else if (msg.method === "client.key") {
          connection.keyId = msg.id;
        } else if (msg.method === "client.action") {
          connection.actionId = msg.id;
        } else if (msg.method === "server.version") {
          wsSendText(socket, { type: "rpc_result", id: msg.id, ok: true, payload: { rex_version: "1.0.1", api_revision: 31 } });
        } else if (msg.method === "session.attach_all") {
          wsSendText(socket, { type: "rpc_result", id: msg.id, ok: true, payload: { sessions: [{ session_id: "session:gw-1", label: "gw" }] } });
        } else if (msg.method === "session.list") {
          wsSendText(socket, { type: "rpc_result", id: msg.id, ok: true, payload: { sessions: [{ session_id: "session:gw-1", label: "gw" }] } });
        } else if (msg.method === "session.attach" || msg.method === "session.view") {
          const gwView = {
            session_id: "session:gw-1",
            label: "gw",
            revision: 1,
            active_window_id: "window:gw-1",
            windows: [
              {
                window_id: "window:gw-1",
                label: "active-tab",
                focused_block_id: "block:gw-1",
                layers: [{ layer_id: "layer:1", kind: "tiled", bounds: [0, 0, 1, 1], layout: { block_id: "block:gw-1" }, blocks: [{ block_id: "block:gw-1", label: "shell" }] }],
              },
              {
                window_id: "window:gw-2",
                label: "bg-tab",
                focused_block_id: "block:gw-2",
                layers: [{ layer_id: "layer:2", kind: "tiled", bounds: [0, 0, 1, 1], layout: { block_id: "block:gw-2" }, blocks: [{ block_id: "block:gw-2", label: "agent" }] }],
              },
            ],
          };
          wsSendText(socket, {
            type: "rpc_result",
            id: msg.id,
            ok: true,
            payload: msg.method === "session.attach" ? { client_id: "client:e2e", view: gwView } : gwView,
          });
        } else if (msg.method === "block.method" && msg.payload?.method === "program_status") {
          const isBg = msg.payload?.block_id === "block:gw-2";
          if (isBg) {
            // Simulate racing live child events arriving BEFORE startup `program_status` resolves (S3-R6-P2-2 / S3-R6-P3-1 / S4-R5-P2-05)!
            wsSendText(socket, {
              type: "rex.event",
              seq: 49,
              payload: {
                type: "session_event",
                payload: {
                  session_id: "session:gw-1",
                  event: {
                    type: "block_event",
                    payload: {
                      block_id: "block:gw-2",
                      creator_name: "com.superlogical.terminal",
                      name: "program_status_changed",
                      payload: { id: "build", record: { state: "working", title: "Cargo", msg: "Compiling" } },
                    },
                  },
                },
              },
            });
            wsSendText(socket, {
              type: "rex.event",
              seq: 50,
              payload: {
                type: "session_event",
                payload: {
                  session_id: "session:gw-1",
                  event: {
                    type: "block_event",
                    payload: {
                      block_id: "block:gw-2",
                      creator_name: "com.superlogical.terminal",
                      name: "program_status_removed",
                      payload: { ids: ["build"], reason: "explicit" },
                    },
                  },
                },
              },
            });
            setTimeout(() => {
              wsSendText(socket, {
                type: "rpc_result",
                id: msg.id,
                ok: true,
                payload: {
                  records: [
                    { state: "blocked", kind: "permission", title: "Startup Gate", msg: "Waiting on connect", updated_at: new Date().toISOString() },
                    { id: "build", state: "working", title: "Cargo", msg: "Stale in-flight snapshot", updated_at: new Date().toISOString() },
                  ],
                },
              });
            }, 30);
          } else {
            wsSendText(socket, { type: "rpc_result", id: msg.id, ok: true, payload: { records: [] } });
          }
        } else {
          wsSendText(socket, { type: "rpc_result", id: msg.id, ok: true, payload: {} });
        }
      }
    }
  });
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();

const webkit = process.argv.includes("--webkit");
const firefoxGL = process.argv.includes("--firefox-webgl");
const firefox = firefoxGL || process.argv.includes("--firefox");
const workspaceOnly = process.argv.includes("--workspace");
const browser = firefox ? await playwright.firefox.launch(firefoxGL ? {
  headless: false, firefoxUserPrefs: { "webgl.force-enabled": true },
} : {}) : webkit ? await playwright.webkit.launch({
  executablePath: process.env.WEBKIT_EXECUTABLE_PATH,
}) : await playwright.chromium.launch(process.argv.includes("--chrome") ? {
  channel: "chrome", headless: true, args: ["--enable-gpu", "--use-gl=angle", "--use-angle=gl", "--ozone-platform=x11"],
} : {
  headless: true,
  args: ["--enable-webgl", "--ignore-gpu-blocklist", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});

console.log("Engine:", browser.browserType().name(), browser.version());
const results = [];
async function runStep(name, fn) {
  const t0 = Date.now();
  await fn();
  results.push({ name, ms: Date.now() - t0, status: "PASS" });
  console.log(`  [PASS] ${name} (${Date.now() - t0}ms)`);
}

// WebKit tries to insert a user-agent stylesheet for a bare native
// select under strict CSP. Verify the source of *each* exception.
const createLine = fs.readFileSync(path.join(ROOT, "web/src/ui/dom.js"), "utf8").split("\n")
  .findIndex(line => line.includes("const node = document.createElement(tag)")) + 1;
if (webkit) browser.on("context", context => {
  context.addInitScript(line => {
    document.addEventListener("securitypolicyviolation", event => {
      if (event.blockedURI === "inline" && event.effectiveDirective.startsWith("style-src") &&
          event.sourceFile.endsWith("/web/src/ui/dom.js") && event.lineNumber === line) return;
      console.error("Unexpected policy violation", event.sourceFile, event.lineNumber, event.effectiveDirective);
    });
  }, createLine);
});
function nativeSelectDiagnostic(msg) {
  return webkit && msg.text().startsWith("Refused to apply a stylesheet because its hash,");
}

async function assertZeroAxeViolations(page, label) {
  const hasAxe = await page.evaluate(() => Boolean(window.axe));
  if (!hasAxe) await page.addScriptTag({ url: "/__e2e__/axe.min.js" });
  const axe = await page.evaluate(() => window.axe.run(document.body));
  const bad = axe.violations.filter((v) => ["critical", "serious"].includes(v.impact));
  assert.equal(
    bad.length,
    0,
    `${label} axe violations: ${JSON.stringify(bad.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map(n => [n.target, n.failureSummary]) })))}`,
  );
}

async function runDesktopSuites() {
  const page = await browser.newPage({ viewport: { width: 1366, height: 820 } });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !nativeSelectDiagnostic(msg)) pageErrors.push(msg.text());
  });

  await page.goto(`http://127.0.0.1:${port}/web/standalone/index.html?mode=mock`, { waitUntil: "networkidle" });
  await page.waitForSelector(".rr-tab", { timeout: 10_000 });
  await page.waitForSelector(".rr-pane-canvas", { timeout: 10_000 });

  const { hasGL, software, renderer } = await page.evaluate(() => {
    const gl = document.createElement("canvas").getContext("webgl2");
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    const slot = window.__rexRuneApp;
    return {
      hasGL: !!gl,
      software: info && /swiftshader|llvmpipe|softpipe/i.test(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)),
      renderer: slot.panes.get(slot.focusedBlockId).renderer.gl ? "WebGL2" : "Canvas2D",
    };
  });
  if (software || !hasGL) assert.equal(renderer, "Canvas2D", "Automatic mode avoids software WebGL");
  if (!webkit && !firefox) assert.ok(hasGL, "Chromium must exercise WebGL2");
  if (firefoxGL) assert.ok(hasGL, "Firefox WebGL2 required for --firefox-webgl");
  console.log("Desktop renderer", renderer, "WebGL2 available", hasGL);

  await runStep("1. Zero literal 'null'/'undefined' & canonical Rex rev-31 tab names", async () => {
    const bodyText = await page.evaluate(() => document.body.innerText);
    assert.ok(!/\bnull\b/.test(bodyText), `Found literal 'null' in DOM text:\n${bodyText}`);
    assert.ok(!/\bundefined\b/.test(bodyText), `Found literal 'undefined' in DOM text:\n${bodyText}`);
    const tabs = await page.locator(".rr-tab .rr-tab-title").allTextContents();
    assert.deepEqual(tabs, ["shell", "builds"]);
  });

  await runStep("2. Right-click tab menu, human 120ms dblclick rename & live PTY title immunity", async () => {
    // Human-paced 120ms double-click on active tab opens inline rename (F-2-7)!
    const firstTabMain = page.locator(".rr-tab .rr-tab-main").first();
    await firstTabMain.click();
    await page.waitForTimeout(120);
    await firstTabMain.dblclick();
    const input = page.locator(".rr-tab-rename-input");
    await input.waitFor({ state: "visible" });
    await input.fill("driver-main");
    // Fire a live OSC 2 title update mid-rename: must NOT destroy the inline rename input!
    await page.evaluate(() => {
      const app = window.__rexRuneApp;
      app._handlePtyOutput(app.focusedBlockId, new TextEncoder().encode("\x1b]2;noisy-title\x07"));
    });
    assert.equal(await input.inputValue(), "driver-main");
    await input.press("Enter");
    await page.waitForFunction(() => document.querySelector(".rr-tab .rr-tab-title")?.textContent === "driver-main");
  });

  await runStep("3. Tab reorder, post-click terminal typing (F-2-22), WebGL2 retention across tab switch (R2-P1-1), close & Undo", async () => {
    const firstTab = page.locator(".rr-tab").first();
    await firstTab.click({ button: "right" });
    await page.click('[data-ctx-action="tab.move_right"]');
    await page.waitForFunction(() => {
      const titles = [...document.querySelectorAll(".rr-tab .rr-tab-title")].map((n) => n.textContent);
      return titles[0] === "builds" && titles[1] === "driver-main";
    });

    // Exercise explicit WebGL even on a software-only CI machine.
    await page.evaluate(() => window.__rexRuneApp._updateSettings({ renderer: "webgl2" }));
    // Switch Tab 2 -> Tab 1 -> Tab 2 and verify WebGL2 context stays live (NOT downgraded to Canvas2D -> R2-P1-1!)
    await page.locator(".rr-tab .rr-tab-main").nth(0).click();
    await page.locator(".rr-tab .rr-tab-main").nth(1).click();
    const webglAlive = await page.evaluate(() => {
      const p = [...window.__rexRuneApp.panes.values()].find((x) => x.mounted);
      return p?.renderer?.gl && !p.renderer.gl.isContextLost() ? 'gl' : p?.renderer?.ctx ? 'canvas' : null;
    });
    assert.equal(webglAlive, hasGL ? "gl" : "canvas", "Tab revisit MUST retain an active non-lost WebGL2 context!");

    // Click New Tab, then type Enter -> MUST go to PTY and NOT spawn a 4th duplicate tab (F-2-22 P0!)
    await page.click('[data-rr-ctl="new-tab"]');
    await page.waitForFunction(() => document.querySelectorAll(".rr-tab").length === 3);
    await page.keyboard.press("Enter");
    assert.equal(await page.locator(".rr-tab").count(), 3, "Pressing Enter after clicking New Tab must NOT spawn another tab!");

    // Close Other Tabs MUST show confirmation dialog with Keep running focused
    await page.locator(".rr-tab").first().click({ button: "right" });
    await page.click('[data-ctx-action="tab.close_others"]');
    await page.waitForSelector(".rr-modal-title");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Keep running");
    await page.keyboard.press("Escape");

    // Close 3rd tab -> verify confirmation & Undo Close
    await page.locator(".rr-tab .rr-tab-close").nth(2).click();
    await page.waitForSelector(".rr-modal-title");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Keep running");
    await page.click(".rr-modal .rr-btn.danger");
    await page.waitForFunction(() => document.querySelectorAll(".rr-tab").length === 2);

    await page.click('[data-rr-ctl="undo-close"]');
    await page.waitForFunction(() => document.querySelectorAll(".rr-tab").length === 3);
  });

  await runStep("4. Split panes, pane header buttons & dblclick rename (unfocused click bug fix), drag divider", async () => {
    await page.click('[data-rr-ctl="split-right"]');
    await page.waitForFunction(() => document.querySelectorAll(".rr-pane").length === 2);

    // Click Split Down directly on the UNFOCUSED first pane's header (tests F-2-1!)
    const firstPane = page.locator(".rr-pane").first();
    const splitDown = firstPane.locator('button[aria-label="Split down"]');
    await page.mouse.move(0, 0);
    assert.deepEqual(await splitDown.evaluate(button => {
      const style = getComputedStyle(button);
      return [style.opacity, style.pointerEvents];
    }), ["0", "none"]);
    await firstPane.locator(".rr-pane-header").hover();
    assert.equal(await splitDown.evaluate(button => getComputedStyle(button).opacity), "1");
    await splitDown.click();
    await page.waitForFunction(() => document.querySelectorAll(".rr-pane").length === 3);

    // Double-click pane title to rename (tests F-2-1!)
    await firstPane.locator(".rr-pane-title").dblclick();
    await page.waitForSelector('.rr-modal-title:has-text("Rename Pane")');
    await page.fill(".rr-modal .rr-input", "primary-shell");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector(".rr-pane-title")?.textContent === "primary-shell");

    // Drag split divider and verify ratio persists cleanly
    const divider = page.locator(".rr-divider.axis-horizontal").first();
    const box = await divider.boundingBox();
    assert.ok(box && box.width > 0);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 80, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
    const newGrow = await page.evaluate(() => parseFloat(document.querySelector(".rr-split-child")?.style.flexGrow || "0.5"));
    assert.ok(newGrow > 0.52, `Expected dragged flexGrow > 0.52, got ${newGrow}`);

    // Ports (joining top-level processes[] by pid), Resume (with Untrusted badge), and Directory picker (dir vs file)
    await firstPane.click({ button: "right" });
    await page.click('[data-ctx-action="pane.ports"]');
    await page.waitForSelector(".rr-table");
    const portsText = await page.locator(".rr-table").innerText();
    assert.ok(portsText.includes("3000") && portsText.includes("vite (4120)"), `Expected joined process 'vite (4120)', got: ${portsText}`);
    await page.keyboard.press("Escape");

    await firstPane.click({ button: "right" });
    await page.click('[data-ctx-action="pane.resume"]');
    await page.waitForSelector(".rr-badge.untrusted");
    assert.ok((await page.locator(".rr-modal-body").innerText()).includes("nvim"));
    await page.keyboard.press("Escape");

    await firstPane.click({ button: "right" });
    await page.click('[data-ctx-action="pane.insert_path"]');
    await page.waitForSelector(".rr-dir-list .rr-list-row");
    const dirText = await page.locator(".rr-dir-list").innerText();
    assert.ok(dirText.includes("crates/") && dirText.includes("README.md"));
    await page.keyboard.press("Escape");
  });

  await runStep("5. Floating panes: create, drag/resize deltas, minimize focus reconciliation (P1-07), restore & dock", async () => {
    const firstPane = page.locator(".rr-pane").first();
    await firstPane.click({ button: "right" });
    await page.click('[data-ctx-action="pane.new_float"]');
    const floatPane = page.locator(".rr-pane.floating");
    await floatPane.waitFor({ state: "visible" });
    const floatBlockId = await floatPane.getAttribute("data-block-id");

    // Drag header and verify coordinate delta
    const hdrBox = await floatPane.locator(".rr-pane-header").boundingBox();
    const beforeBox = await floatPane.boundingBox();
    await page.mouse.move(hdrBox.x + 20, hdrBox.y + hdrBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(hdrBox.x + 80, hdrBox.y + hdrBox.height / 2 + 40, { steps: 4 });
    await page.mouse.up();
    const afterDrag = await floatPane.boundingBox();
    assert.ok(afterDrag.x > beforeBox.x + 20 && afterDrag.y > beforeBox.y + 15, "Floating pane header drag must move pane!");

    // SE corner resize and verify size delta
    const rBox = await floatPane.locator(".rr-float-resize").boundingBox();
    await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(rBox.x + 60, rBox.y + 40, { steps: 4 });
    await page.mouse.up();
    const afterResize = await floatPane.boundingBox();
    assert.ok(afterResize.width > afterDrag.width + 20 && afterResize.height > afterDrag.height + 15, "Floating SE resize must grow pane!");

    // Minimize floating pane -> focus MUST move off hidden block AND delayed clipboard paste MUST NOT hit hidden block (R3-P1-04)!
    const pasteTargetBlocked = await page.evaluate(async (bid) => {
      const app = window.__rexRuneApp;
      const dispatched = [];
      const origRpc = app.transport.rpc.bind(app.transport);
      app.transport.rpc = (m, p) => {
        if (m === "block.event" && p?.event?.type === "paste") dispatched.push(p.block_id);
        return origRpc(m, p);
      };
      let releaseClip;
      const origClip = navigator.clipboard;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: () => new Promise((r) => { releaseClip = r; }) },
      });
      const p = app._pasteFromClipboard(bid);
      // Minimize BEFORE clipboard resolves!
      app._minimizeFloatPane(bid);
      releaseClip("should-never-paste");
      await p;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClip });
      app.transport.rpc = origRpc;
      return { dispatched, focusedAfterMin: app.focusedBlockId };
    }, floatBlockId);
    assert.deepEqual(pasteTargetBlocked.dispatched, [], "Delayed clipboard paste MUST NOT reach minimized floating pane!");
    assert.notEqual(pasteTargetBlocked.focusedAfterMin, floatBlockId, "Minimized floating pane must NOT remain focused!");
    const chip = page.locator(".rr-float-chip").first();
    await chip.waitFor({ state: "visible" });

    // Restore floating pane
    await chip.click();
    await floatPane.waitFor({ state: "visible" });

    // Dock back into tiled layout and verify inline left/top cleared
    await floatPane.locator('button[aria-label="Dock pane"]').click();
    await page.waitForFunction(() => document.querySelectorAll(".rr-pane.floating").length === 0);
  });

  await runStep("6. Command Palette (Tab/Escape trap + axe), Theme switch & Session Switcher", async () => {
    await page.click('[data-rr-ctl="palette-btn"]');
    await page.waitForSelector(".rr-palette-dialog");
    await assertZeroAxeViolations(page, "Command Palette");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector(".rr-palette-backdrop")?.hidden === true);

    await page.click('[data-rr-ctl="palette-btn"]');
    await page.fill(".rr-palette-input", "Catppuccin Mocha");
    await page.keyboard.press("Enter");
    const bgVar = await page.evaluate(() => getComputedStyle(document.querySelector(".rr-root")).getPropertyValue("--rr-bg").trim());
    assert.equal(bgVar.toUpperCase(), "#1E1E2E");

    await page.keyboard.press("Control+k");
    await page.waitForSelector(".rr-palette-dialog");
    await page.fill(".rr-palette-input", "metrics");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector(".rr-tab.active .rr-tab-title")?.textContent === "metrics");
  });

  await runStep("7. Copy Mode `/` search handoff, zero PTY leak, Ctrl+Shift+C safety & button Enter safety", async () => {
    // Verify pressing Enter on focused toolbar button does NOT leak \r to PTY
    const sentBefore = await page.evaluate(() => {
      const app = window.__rexRuneApp;
      const sent = [];
      const orig = app.transport.sendInput.bind(app.transport);
      app.transport.sendInput = (bid, data) => { sent.push(data); return orig(bid, data); };
      window.__sentInputs = sent;
      return sent.length;
    });
    await page.locator('[data-rr-ctl="sidebar-toggle"]').focus();
    await page.keyboard.press("Enter"); // toggles sidebar off
    await page.keyboard.press("Enter"); // toggles sidebar back on
    assert.equal(await page.evaluate(() => window.__sentInputs.length), sentBefore, "Button Enter must never leak to PTY!");

    // Focus terminal and verify Ctrl+Shift+C with empty selection NEVER sends ^C (\x03)
    await page.locator(".rr-pane-canvas").first().click();
    await page.keyboard.press("Control+Shift+C");
    assert.equal(await page.evaluate(() => window.__sentInputs.includes("\x03")), false, "Ctrl+Shift+C must never send ^C!");

    // Feed 3 distinct matches, enter Copy Mode, go to top (gg), press `/` -> `needle` -> Enter: MUST land on Match 0 (F-2-3!)
    await page.evaluate(() => {
      const app = window.__rexRuneApp;
      const p = app.panes.get(app.focusedBlockId);
      app.wasm.reset(p.handle);
      app.wasm.feed(p.handle, "alpha needle1\r\nbeta needle2\r\ngamma needle3\r\n");
      p.dirty = true;
    });
    await page.keyboard.press("Control+Shift+X");
    await page.waitForSelector(".rr-copy-chip:not([hidden])");
    await page.keyboard.press("g");
    await page.keyboard.press("g");
    await page.keyboard.press("/");
    const findInput = page.locator(".rr-find-bar:not([hidden]) .rr-find-input");
    await findInput.waitFor({ state: "visible" });
    await findInput.fill("needle");
    await findInput.press("Enter");
    await page.waitForFunction(() => document.querySelector(".rr-find-bar:not([hidden])") === null);
    assert.ok(await page.locator(".rr-copy-chip:not([hidden])").isVisible());
    const matchInfo = await page.evaluate(() => {
      const app = window.__rexRuneApp;
      const p = app.panes.get(app.focusedBlockId);
      return { cur: app.wasm.searchCurrent(p.handle), cm: app.wasm.cursorAndModes(p.handle) };
    });
    assert.equal(matchInfo.cur, 0, "Copy Mode `/` -> Enter MUST land on Match 0, not skip to Match 1!");
    assert.equal(matchInfo.cm.y, 0);
    // Press 'v' -> VISUAL mode, 'y' -> yank, exits copy mode cleanly with ZERO PTY input sent!
    await page.keyboard.press("v");
    assert.ok((await page.locator(".rr-copy-chip:not([hidden])").innerText()).includes("VISUAL"));
    await page.keyboard.press("y");
    await page.waitForFunction(() => document.querySelectorAll(".rr-copy-chip:not([hidden])").length === 0);
    assert.equal(await page.evaluate(() => window.__sentInputs.length), sentBefore, "Copy mode keys must never leak to PTY!");
  });

  await runStep("8. Activity Center dual counts, muted tab silence & persistent sidebar filter focus", async () => {
    // Inject waiting on off-screen block 1 and error on off-screen block 2
    await page.evaluate(() => {
      const app = window.__rexRuneApp;
      const enc = new TextEncoder();
      app._handlePtyOutput("block:workstation-1", enc.encode('\x1b]7501;{"state":"waiting","detail":"Approval required"}\x07'));
      app._handlePtyOutput("block:workstation-2", enc.encode('\x1b]7501;{"state":"error","detail":"Build failed"}\x07'));
    });
    await page.waitForSelector('[data-rr-ctl="activity-chip"]');
    assert.equal(await page.locator('[data-rr-ctl="activity-chip"]').textContent(), "1 needs you · 1 error");

    // Mute window:workstation-2 -> excluded from attention chip!
    await page.evaluate(() => window.__rexRuneApp.activity.toggleMute("window:workstation-2"));
    await page.waitForFunction(() => document.querySelector('[data-rr-ctl="activity-chip"]')?.textContent === "1 needs you");

    // Verify sidebar filter keeps focus while typing and during chrome refresh
    const filter = page.locator(".rr-side-filter");
    await filter.focus();
    await filter.type("metrics");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("rr-side-filter")), true);
    await filter.fill("");
  });

  await runStep("9. Settings Modal live persistence, WebGL2->Canvas2D live switch & axe-core inside Settings", async () => {
    await page.click('[data-rr-ctl="settings-btn"]');
    await page.waitForSelector(".rr-settings-layout");
    await assertZeroAxeViolations(page, "Settings Interface Tab");

    // Switch to Terminal tab and switch WebGL2 -> Canvas2D live (tests fresh canvas swap P0-3!)
    await page.locator('.rr-settings-tab:has-text("Terminal")').click();
    await assertZeroAxeViolations(page, "Settings Terminal Tab");
    await page.selectOption('select[aria-label="Rendering engine"]', "canvas2d");
    const isCanvas2d = await page.evaluate(() => {
      const p = [...window.__rexRuneApp.panes.values()].find((x) => x.mounted);
      return Boolean(p?.renderer?.ctx);
    });
    assert.equal(isCanvas2d, true, "Canvas2D context must initialize cleanly on live renderer switch!");

    // Switch back to WebGL2 -> verify WebGL2 re-attaches cleanly!
    await page.selectOption('select[aria-label="Rendering engine"]', "webgl2");
    const isWebgl2 = await page.evaluate(() => {
      const p = [...window.__rexRuneApp.panes.values()].find((x) => x.mounted);
      return p?.renderer?.gl ? "gl" : p?.renderer?.ctx ? "canvas" : null;
    });
    assert.equal(isWebgl2, hasGL ? "gl" : "canvas", "WebGL2 context must re-initialize cleanly after Canvas2D switch!");

    // Check remaining tabs + axe
    for (const tabName of ["Shortcuts", "Notifications", "About", "Interface"]) {
      await page.locator(`.rr-settings-tab:has-text("${tabName}")`).click();
      await assertZeroAxeViolations(page, `Settings ${tabName} Tab`);
    }

    // Verify toggle state persists across tab switch (tests F-2-2 fresh getSettings!)
    const showTabNums = page.locator('input[aria-label="Show tab numbers"]');
    await showTabNums.uncheck();
    await page.locator('.rr-settings-tab:has-text("About")').click();
    await page.locator('.rr-settings-tab:has-text("Interface")').click();
    assert.equal(await page.locator('input[aria-label="Show tab numbers"]').isChecked(), false);

    await page.keyboard.press("Escape");
  });

  await runStep("10. Mobile 375x812 responsive layout, zero console errors & root axe-core audit", async () => {
    await assertZeroAxeViolations(page, "Main Workspace (Desktop)");

    await page.setViewportSize({ width: 375, height: 812 });
    await page.waitForTimeout(150);
    const tabStripWidth = await page.evaluate(() => document.querySelector(".rr-tabs")?.getBoundingClientRect().width || 0);
    assert.ok(tabStripWidth >= 140, `Expected mobile tab strip >= 140px, got ${tabStripWidth}px`);

    // Tap sidebar backdrop to dismiss mobile sidebar drawer
    const backdrop = page.locator(".rr-sidebar-backdrop");
    if (await backdrop.isVisible()) {
      await backdrop.click({ position: { x: 320, y: 200 } });
      await page.waitForFunction(() => document.querySelector(".rr-sidebar")?.hidden === true);
    }

    assert.deepEqual(pageErrors, [], `Console/page errors occurred: ${pageErrors.join("; ")}`);

    // Verify S3-1 & S3-R3-P1-2: standalone query-param bypasses are blocked AND valid same-origin ?ws= & ?targets= work without double-prefixing!
    const mobilePage = await browser.newPage({ viewport: { width: 375, height: 812 } });
    const mobileErrors = [];
    mobilePage.on("pageerror", (err) => mobileErrors.push(`pageerror: ${err.message}`));
    mobilePage.on("console", (msg) => {
      if (msg.type() === "error" && !nativeSelectDiagnostic(msg)) mobileErrors.push(`console.error: ${msg.text()}`);
    });
    const foreignReqs = [];
    mobilePage.on("request", (req) => {
      if (!req.url().startsWith(`http://127.0.0.1:${port}`)) foreignReqs.push(req.url());
    });
    await mobilePage.goto(`http://127.0.0.1:${port}/web/standalone/index.html?mode=mock&wasm=/.//evil.example/evil.wasm`, { waitUntil: "networkidle" });
    await mobilePage.waitForSelector(".rr-tab", { timeout: 10_000 });
    assert.deepEqual(foreignReqs, [], `Foreign WASM bypass occurred: ${foreignReqs.join(", ")}`);
    assert.deepEqual(mobileErrors, [], `Standalone strict-CSP errors occurred: ${mobileErrors.join("; ")}`);
    // Verify F-2-15: fresh 375px mobile visit defaults sidebar closed!
    assert.equal(await mobilePage.evaluate(() => document.querySelector(".rr-sidebar")?.hidden), true);

    // Verify real GatewayRexTransport WebSocket connection, 0 console/page errors, AND authentic Rex 1.0.1
    // off-screen `block_event` (`{ block_id, creator_name, name, payload: { id, record } }`) -> visible Activity Chip!
    const gwPage = await browser.newPage({ viewport: { width: 1024, height: 700 } });
    const gwErrors = [];
    gwPage.on("pageerror", (err) => gwErrors.push(`pageerror: ${err.message}`));
    gwPage.on("console", (msg) => {
      if (msg.type() === "error" && !nativeSelectDiagnostic(msg)) gwErrors.push(`console.error: ${msg.text()}`);
    });
    await gwPage.goto(`http://127.0.0.1:${port}/web/standalone/index.html?mode=gateway&targets=/custom/targets&ws=/custom/ws`, { waitUntil: "domcontentloaded" });
    await gwPage.waitForSelector('.rr-tab.active .rr-tab-title:has-text("active-tab")', { timeout: 10_000 });
    assert.ok(gwOpenedUrls.includes("/custom/ws?target=drv-1"), `Expected WS upgrade at /custom/ws?target=drv-1, saw: ${JSON.stringify(gwOpenedUrls)}`);

    // 1. Startup `program_status` sync with racing live child `build` events MUST preserve pre-existing blocked root `""` ("1 needs you")
    // AND keep the live-removed stale `build` record absent (S3-R6-P2-2 / S3-R6-P3-1 / S4-R5-P2-05)!
    await gwPage.waitForFunction(() => document.querySelector('[data-rr-ctl="activity-chip"]')?.textContent === "1 needs you", { timeout: 5_000 });
    const syncedKeys = await gwPage.evaluate(() => [...(window.__rexRuneApp?.activity?.getBlock("block:gw-2")?.records?.keys() || [])]);
    assert.deepEqual(syncedKeys, [""], `Expected only root "" surviving causal startup merge, got ${JSON.stringify(syncedKeys)}`);

    // 2. OSC 7501 support query (`?`) & unknown state on the blocked pane MUST NOT overwrite `"waiting"` / `"1 needs you"` (S3-R6-P2-1 / S3-R7-P2-2 / S3-R7-P3-1)!
    const afterQuery = await gwPage.evaluate(async () => {
      const app = window.__rexRuneApp;
      const te = new TextEncoder();
      app._handlePtyOutput("block:gw-2", te.encode("\x1b]7501;?\x07\x1b]7501;state=unknown_future\x07"));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        state: app.activity.getBlock("block:gw-2")?.state,
        chip: document.querySelector('[data-rr-ctl="activity-chip"]')?.textContent || null,
      };
    });
    assert.equal(afterQuery.state, "waiting", "OSC 7501 ? query or unknown state must never overwrite active waiting state!");
    assert.equal(afterQuery.chip, "1 needs you");

    // 3. Remove root record `ids: [""]` -> Activity chip clears cleanly!
    for (const sock of gwSockets) {
      wsSendText(sock, {
        type: "rex.event",
        seq: 52,
        payload: {
          type: "session_event",
          payload: {
            session_id: "session:gw-1",
            event: {
              type: "block_event",
              payload: {
                block_id: "block:gw-2",
                creator_name: "com.superlogical.terminal",
                name: "program_status_removed",
                payload: { ids: [""], reason: "explicit" },
              },
            },
          },
        },
      });
    }
    await gwPage.waitForFunction(() => document.querySelector('[data-rr-ctl="activity-chip"]') === null, { timeout: 5_000 });

    // 4. Real Rex 1.0.1 string `progress_report` (`state: "set"`, `progress: 42` -> `"remove"`) (S3-R5-P1-1)!
    for (const sock of gwSockets) {
      wsSendText(sock, {
        type: "rex.event",
        seq: 53,
        payload: {
          type: "session_event",
          payload: {
            session_id: "session:gw-1",
            event: {
              type: "block_event",
              payload: {
                block_id: "block:gw-2",
                creator_name: "com.superlogical.terminal",
                name: "progress_report",
                payload: { state: "set", progress: 42 },
              },
            },
          },
        },
      });
    }
    await gwPage.waitForFunction(() => {
      const b = window.__rexRuneApp?.activity?.getBlock("block:gw-2");
      return b && b.progressState === 1 && b.progressPct === 42;
    }, { timeout: 5_000 });
    for (const sock of gwSockets) {
      wsSendText(sock, {
        type: "rex.event",
        seq: 54,
        payload: {
          type: "session_event",
          payload: {
            session_id: "session:gw-1",
            event: {
              type: "block_event",
              payload: {
                block_id: "block:gw-2",
                creator_name: "com.superlogical.terminal",
                name: "progress_report",
                payload: { state: "remove", progress: 0 },
              },
            },
          },
        },
      });
    }
    await gwPage.waitForFunction(() => window.__rexRuneApp?.activity?.getBlock("block:gw-2")?.progressState === 0, { timeout: 5_000 });

    // 5. Deterministic workspace concurrency regressions (S4-R5-P1-02, S4-R6-P1-01, S4-R5-P1-03, S3-R6-P3-1):
    //    (a) `_moveSession` stale `session.list` cannot resurrect destroyed session;
    //    (b) superseded `_bootstrapSessions` still completes initialization with latest membership;
    //    (c) delayed prior-gen `_refreshSessionView` never decrements current gen's `inflightViewSessions`;
    //    (d) `connectTarget()` clears stale activity/progress.
    const concurrencyCheck = await gwPage.evaluate(async () => {
      const app = window.__rexRuneApp;
      const origRpc = app.transport.rpc.bind(app.transport);
      const origConnect = app.transport.connect.bind(app.transport);
      try {
        // (a) _moveSession stale list reply must be rejected when a newer destroy/list already landed
        app.sessions = [{ session_id: "session:a", label: "a" }, { session_id: "session:b", label: "b" }];
        app.lastAcceptedListSeq = 0;
        app.sessionListSeq = 0;
        let resolveStaleMoveList;
        let listCalls = 0;
        app.transport.rpc = (m, p) => {
          if (m === "session.move") return Promise.resolve({});
          if (m === "session.list") {
            listCalls++;
            if (listCalls === 1) return new Promise((r) => { resolveStaleMoveList = r; });
            return Promise.resolve({ sessions: [{ session_id: "session:a", label: "a" }] });
          }
          return Promise.resolve({});
        };
        const moveP = app._moveSession("session:a", 1);
        await new Promise((r) => setTimeout(r, 0));
        // Simulate session:b destroyed and newer list (seq 2) completing before move's list (seq 1)
        app._handleRexEvent("session_destroyed", { session_id: "session:b" });
        await new Promise((r) => setTimeout(r, 10));
        resolveStaleMoveList({ sessions: [{ session_id: "session:b", label: "b" }, { session_id: "session:a", label: "a" }] });
        await moveP;
        const moveSessionIds = app.sessions.map((s) => s.session_id);

        // (b) Superseded _bootstrapSessions must NOT abort with activeSessionId === null!
        app.connGen++;
        const bootGen = app.connGen;
        app.sessions = [];
        app.views.clear();
        app.destroyedSessions.clear();
        app.sessionDestroyedAt.clear();
        app.activeSessionId = null;
        app.activeWindowId = null;
        app.lastAcceptedListSeq = 0;
        app.sessionListSeq = 0;
        let resolveBootList;
        let bootListCount = 0;
        app.transport.rpc = (m, p) => {
          if (m === "server.version") return Promise.resolve({ rex_version: "1.0.1", api_revision: 31 });
          if (m === "session.attach_all") return Promise.resolve({ sessions: [{ session_id: "session:boot-1", label: "boot" }] });
          if (m === "session.list") {
            bootListCount++;
            if (bootListCount === 1) return new Promise((r) => { resolveBootList = r; });
            return Promise.resolve({ sessions: [{ session_id: "session:boot-1", label: "boot-renamed" }] });
          }
          if (m === "session.view") {
            return Promise.resolve({
              session_id: "session:boot-1",
              label: "boot-renamed",
              revision: 1,
              active_window_id: "window:boot-1",
              windows: [{ window_id: "window:boot-1", label: "shell", focused_block_id: "block:boot-1", layers: [{ kind: "tiled", layout: { block_id: "block:boot-1" }, blocks: [{ block_id: "block:boot-1", label: "shell" }] }] }],
            });
          }
          return Promise.resolve({ records: [] });
        };
        const bootP = app._bootstrapSessions(bootGen);
        await new Promise((r) => setTimeout(r, 0));
        // Event supersedes bootstrap's list seq before bootstrap's own list resolves!
        app._handleRexEvent("session_label_changed", { session_id: "session:boot-1" });
        await new Promise((r) => setTimeout(r, 10));
        resolveBootList({ sessions: [{ session_id: "session:boot-1", label: "boot" }] });
        await bootP;
        const bootActiveSid = app.activeSessionId;
        const bootActiveWid = app.activeWindowId;

        // (c) Delayed prior-generation _refreshSessionView MUST NOT decrement current generation's inflightViewSessions!
        let resolveOldView;
        app.transport.rpc = () => new Promise((r) => { resolveOldView = r; });
        const oldGen = app.connGen;
        const oldViewP = app._refreshSessionView("session:boot-1", oldGen);
        app.connGen++;
        app.inflightViewSessions.clear();
        app.inflightViewSessions.set("session:boot-1", 1);
        resolveOldView({ session_id: "session:boot-1", revision: 99, windows: [] });
        await oldViewP;
        const inflightAfterOld = app.inflightViewSessions.get("session:boot-1");

        // (d) Reverse-order startup: bootstrap initial list returns empty FIRST, then session_created newer list returns session:rev-1 (S4-R7-P1-02)!
        app.connGen++;
        const revGen = app.connGen;
        app.sessions = [];
        app.views.clear();
        app.destroyedSessions.clear();
        app.sessionDestroyedAt.clear();
        app.activeSessionId = null;
        app.activeWindowId = null;
        app.lastAcceptedListSeq = 0;
        app.sessionListSeq = 0;
        let revListCount = 0;
        let resolveNewerList;
        let revSubCount = 0;
        let revStatusCount = 0;
        const origSub = app.transport.subscribe.bind(app.transport);
        app.transport.subscribe = (s, b, g) => {
          if (s === "session:rev-1") revSubCount++;
          return origSub(s, b, g);
        };
        app.transport.rpc = (m, p) => {
          if (m === "server.version") return Promise.resolve({ rex_version: "1.0.1", api_revision: 31 });
          if (m === "session.attach_all") return Promise.resolve({ sessions: [] });
          if (m === "session.list") {
            revListCount++;
            if (revListCount === 1) return Promise.resolve({ sessions: [] });
            return new Promise((r) => { resolveNewerList = r; });
          }
          if (m === "session.view") {
            return Promise.resolve({
              session_id: "session:rev-1",
              label: "rev",
              revision: 1,
              active_window_id: "window:rev-1",
              windows: [{ window_id: "window:rev-1", label: "shell", focused_block_id: "block:rev-1", layers: [{ kind: "tiled", layout: { block_id: "block:rev-1" }, blocks: [{ block_id: "block:rev-1", label: "shell" }] }] }],
            });
          }
          if (m === "block.method" && p?.method === "program_status") {
            if (p.block_id === "block:rev-1") revStatusCount++;
            return Promise.resolve({ records: [] });
          }
          return Promise.resolve({});
        };
        const revBootP = app._bootstrapSessions(revGen);
        await new Promise((r) => setTimeout(r, 0));
        app._handleRexEvent("session_created", { session_id: "session:rev-1" });
        await revBootP;
        resolveNewerList({ sessions: [{ session_id: "session:rev-1", label: "rev" }] });
        await new Promise((r) => setTimeout(r, 20));
        app.transport.subscribe = origSub;
        const revState = {
          activeSid: app.activeSessionId,
          activeWid: app.activeWindowId,
          revSubCount,
          revStatusCount,
        };

        // (e) Out-of-order create/destroy membership replies MUST still fetch surviving session view, activate window, subscribe, and sync status (S4-R8-P1-01)!
        app.connGen++;
        const cdGen = app.connGen;
        app.sessions = [{ session_id: "session:old", label: "old" }];
        app.views.clear();
        app.views.set("session:old", {
          session_id: "session:old",
          label: "old",
          revision: 1,
          active_window_id: "window:old",
          windows: [{ window_id: "window:old", label: "old", focused_block_id: "block:old", layers: [{ kind: "tiled", layout: { block_id: "block:old" }, blocks: [{ block_id: "block:old", label: "old" }] }] }],
        });
        app.activeSessionId = "session:old";
        app.activeWindowId = "window:old";
        app.destroyedSessions.clear();
        app.sessionDestroyedAt.clear();
        app.lastAcceptedListSeq = 0;
        app.sessionListSeq = 0;
        let resolveCreateList;
        let resolveDestroyList;
        let cdListIdx = 0;
        let cdSurvStatus = 0;
        app.transport.rpc = (m, p) => {
          if (m === "session.list") {
            cdListIdx++;
            if (cdListIdx === 1) return new Promise((r) => { resolveCreateList = r; });
            return new Promise((r) => { resolveDestroyList = r; });
          }
          if (m === "session.view" && p?.session_id === "session:surv") {
            return Promise.resolve({
              session_id: "session:surv",
              label: "surv",
              revision: 1,
              active_window_id: "window:surv",
              windows: [{ window_id: "window:surv", label: "surv", focused_block_id: "block:surv", layers: [{ kind: "tiled", layout: { block_id: "block:surv" }, blocks: [{ block_id: "block:surv", label: "surv" }] }] }],
            });
          }
          if (m === "block.method" && p?.method === "program_status" && p?.block_id === "block:surv") {
            cdSurvStatus++;
            return Promise.resolve({ records: [] });
          }
          return Promise.resolve({});
        };
        app._handleRexEvent("session_created", { session_id: "session:surv" });
        app._handleRexEvent("session_destroyed", { session_id: "session:old" });
        // Destroy's newer list arrives FIRST, create's older list arrives SECOND!
        resolveDestroyList({ sessions: [{ session_id: "session:surv", label: "surv" }] });
        await new Promise((r) => setTimeout(r, 20));
        resolveCreateList({ sessions: [{ session_id: "session:old", label: "old" }, { session_id: "session:surv", label: "surv" }] });
        await new Promise((r) => setTimeout(r, 20));
        const cdState = {
          activeSid: app.activeSessionId,
          activeWid: app.activeWindowId,
          hasView: app.views.has("session:surv"),
          cdSurvStatus,
        };

        // (f) Coalesced overlapping status syncs (S4-R8-P2-01 / S3-R8-P3-1), subtree clear during pending sync (S4-R8-P2-02),
        //     65-ID overflow resync keeping untouched blocked root + cap <= 64 (S4-R8-P2-03 / S3-R8-P3-2), & orphan prune cleanup!
        let syncRpcCount = 0;
        let resolveSync1;
        app.transport.rpc = (m, p) => {
          if (m === "block.method" && p?.method === "program_status") {
            syncRpcCount++;
            if (syncRpcCount === 1) return new Promise((r) => { resolveSync1 = r; });
            return Promise.resolve({ records: [{ id: "", state: "blocked", title: "Root", msg: "Recovered" }] });
          }
          return Promise.resolve({});
        };
        // Launch TWO overlapping syncs for block:surv -> must coalesce to 1 RPC!
        app.syncedStatusBlocks.delete("block:surv");
        const sp1 = app._syncProgramStatusesForSessions(["session:surv"], cdGen);
        const sp2 = app._syncProgramStatusesForSessions(["session:surv"], cdGen);
        // Fire live subtree clear (`id=build:state=clear`) + 65 distinct child updates/removals while sync #1 is pending:
        const spPane = app._createPaneRecord("block:surv");
        app.panes.set("block:surv", spPane);
        app._handlePtyOutput("block:surv", new TextEncoder().encode("\x1b]7501;id=build:state=clear\x07"));
        for (let i = 0; i < 65; i++) {
          app._handleRexEvent("program_status_changed", { block_id: "block:surv", id: `c/${i}`, record: { state: "working", title: "W", msg: "" } });
          app._handleRexEvent("program_status_removed", { block_id: "block:surv", ids: [`c/${i}`] });
        }
        const trackCap = app.pendingProgramStatusSync.get("block:surv")?.ids?.size ?? -1;
        resolveSync1({
          records: [
            { id: "", state: "blocked", title: "Root", msg: "Untouched" },
            { id: "build/test", state: "error", title: "Stale", msg: "" },
          ],
        });
        await Promise.all([sp1, sp2]);
        const stateAfterOverflowResync = app.activity.getBlock("block:surv")?.state;
        const keysAfterOverflowResync = [...(app.activity.getBlock("block:surv")?.records?.keys() || [])];

        // Verify `_pruneOrphanPanes` cleans pendingProgramStatusSync for removed blocks (S3-R8-P3-2)!
        app.pendingProgramStatusSync.set("block:ghost", { token: 999, ids: new Set(["x"]), clearPrefixes: new Set(), clearAll: false, overflow: false });
        app._pruneOrphanPanes();
        const ghostPruned = !app.pendingProgramStatusSync.has("block:ghost");

        // (f2) Preloaded survivor view before inverted destroy/create list MUST still sync status (S4-R9-P2-01),
        //      AND a second consecutive >64 overflow retry MUST discard the incomplete snapshot without overwriting live blocked/removed root or marking synced (S4-R9-P2-02)!
        app.syncedStatusBlocks.delete("block:surv");
        let preloadedStatusCount = 0;
        app.transport.rpc = (m, p) => {
          if (m === "block.method" && p?.method === "program_status" && p?.block_id === "block:surv") {
            preloadedStatusCount++;
            return Promise.resolve({ records: [{ id: "", state: "blocked", title: "Pre", msg: "Waiting" }] });
          }
          return Promise.resolve({});
        };
        const preReqSeq = ++app.sessionListSeq;
        await app._applyAcceptedSessionList({ sessions: [{ session_id: "session:surv", label: "surv" }] }, preReqSeq, cdGen);
        await new Promise((r) => setTimeout(r, 10));
        const preloadedState = app.activity.getBlock("block:surv")?.state;

        // Second overflow retry test (both live blocked root AND live removed root!):
        async function testDoubleOverflow(liveMode) {
          app.syncedStatusBlocks.delete("block:surv");
          app.activity.clearAll();
          if (liveMode === "removed") {
            app.activity.recordOsc7501("block:surv", { id: "", state: "waiting", label: "Old", detail: "" });
          }
          let calls = 0;
          const resolvers = [];
          app.transport.rpc = (m, p) => {
            if (m === "block.method" && p?.method === "program_status") {
              calls++;
              return new Promise((r) => resolvers.push(r));
            }
            return Promise.resolve({});
          };
          const pSync = app._syncBlockProgramStatus("session:surv", "block:surv", cdGen, 0);
          // Overflow attempt 0 (65 distinct children):
          for (let i = 0; i < 65; i++) {
            app._handleRexEvent("program_status_changed", { block_id: "block:surv", id: `a0/${i}`, record: { state: "working", title: "", msg: "" } });
            app._handleRexEvent("program_status_removed", { block_id: "block:surv", ids: [`a0/${i}`] });
          }
          resolvers[0]({ records: [] });
          await new Promise((r) => setTimeout(r, 10));
          // Overflow attempt 1 (65 distinct children + live root transition AFTER overflow!):
          for (let i = 0; i < 65; i++) {
            app._handleRexEvent("program_status_changed", { block_id: "block:surv", id: `a1/${i}`, record: { state: "working", title: "", msg: "" } });
            app._handleRexEvent("program_status_removed", { block_id: "block:surv", ids: [`a1/${i}`] });
          }
          if (liveMode === "blocked") {
            app._handleRexEvent("program_status_changed", { block_id: "block:surv", id: "", record: { state: "blocked", title: "Live", msg: "Need input" } });
            resolvers[1]({ records: [] }); // stale snapshot says empty -> must NOT erase live blocked root!
          } else {
            app._handleRexEvent("program_status_removed", { block_id: "block:surv", ids: [""] });
            resolvers[1]({ records: [{ id: "", state: "blocked", title: "Stale", msg: "Old" }] }); // stale snapshot says blocked -> must NOT resurrect removed root!
          }
          await pSync;
          return {
            calls,
            state: app.activity.getBlock("block:surv")?.state || "idle",
            markedSynced: app.syncedStatusBlocks.has("block:surv"),
          };
        }
        const dblBlocked = await testDoubleOverflow("blocked");
        const dblRemoved = await testDoubleOverflow("removed");

        // Verify 1,000 post-startup updates leave 0 leaked entries in pendingProgramStatusSync!
        for (let i = 0; i < 1000; i++) {
          app._handleRexEvent("program_status_changed", { block_id: "block:surv", id: `spam/${i}`, record: { state: "working", title: "S", msg: "" } });
          app._handleRexEvent("program_status_removed", { block_id: "block:surv", ids: [`spam/${i}`] });
        }
        const pendingAfterSpam = app.pendingProgramStatusSync.size;

        // (g) Rejected blob_read mid-OSC still runs CAN (0x18) in finally so live output is NEVER swallowed (S4-R7-P2-01)!
        const hPane = app._createPaneRecord("block:rev-1");
        app.panes.set("block:rev-1", hPane);
        app.transport.rpc = (m, p) => {
          if (m === "block.method" && p?.method === "format") {
            return Promise.resolve({ id: "blob-1", content: "\x1b]0;unterminated-title" });
          }
          if (m === "block.method" && p?.method === "blob_read") {
            return Promise.reject(new Error("blob_read transient error"));
          }
          return Promise.resolve({});
        };
        await app._hydratePaneViaFormat("session:rev-1", "block:rev-1", hPane);
        app.wasm.feed(hPane.handle, "LIVE-OK");
        app.wasm.setSelection(hPane.handle, 0, 0, 0, 6, 0);
        const liveAfterRejectedBlob = app.wasm.selectedText(hPane.handle);

        // (h) Reconnect `onReady` resets stuck progress/activity BEFORE bootstrap (S3-R7-P3-2)!
        app.activity.recordProgress("block:gw-2", 1, 80);
        app.transport.rpc = () => new Promise(() => {}); // freeze bootstrap so we inspect onReady's immediate reset!
        app.transport.handlers?.onReady?.({ client_id: "client:reconn", server_version: "1.0.1", api_revision: 31, gatewayManagedHydration: true });
        const activityAfterOnReady = app.activity.byBlock.size;

        // (i) connectTarget() resets prior activity & progress cleanly (S3-R6-P3-1)!
        app.activity.recordProgress("block:gw-2", 1, 80);
        app.transport.connect = () => {};
        app.connectTarget("drv-1");
        const activityAfterConnect = app.activity.byBlock.size;

        return {
          moveSessionIds,
          bootActiveSid,
          bootActiveWid,
          inflightAfterOld,
          revState,
          cdState,
          syncRpcCount,
          trackCap,
          stateAfterOverflowResync,
          keysAfterOverflowResync,
          ghostPruned,
          preloadedStatusCount,
          preloadedState,
          dblBlocked,
          dblRemoved,
          pendingAfterSpam,
          liveAfterRejectedBlob,
          activityAfterOnReady,
          activityAfterConnect,
        };
      } finally {
        app.transport.rpc = origRpc;
        app.transport.connect = origConnect;
      }
    });
    assert.deepEqual(concurrencyCheck.moveSessionIds, ["session:a"], "Stale _moveSession list must not resurrect destroyed session!");
    assert.equal(concurrencyCheck.bootActiveSid, "session:boot-1", "Superseded _bootstrapSessions must still activate latest session!");
    assert.equal(concurrencyCheck.bootActiveWid, "window:boot-1", "Superseded _bootstrapSessions must still activate window!");
    assert.equal(concurrencyCheck.inflightAfterOld, 1, "Prior-gen _refreshSessionView must not decrement current gen refcount!");
    assert.equal(concurrencyCheck.revState.activeSid, "session:rev-1", "Reverse-order startup must activate newly created session!");
    assert.equal(concurrencyCheck.revState.activeWid, "window:rev-1", "Reverse-order startup must activate window!");
    assert.ok(concurrencyCheck.revState.revSubCount >= 1, "Reverse-order startup must send subscribe!");
    assert.ok(concurrencyCheck.revState.revStatusCount >= 1, "Reverse-order startup must request program_status!");
    assert.equal(concurrencyCheck.cdState.activeSid, "session:surv", "Create/destroy inverted list order must keep surviving session active!");
    assert.equal(concurrencyCheck.cdState.activeWid, "window:surv", "Create/destroy inverted list order must activate surviving window!");
    assert.equal(concurrencyCheck.cdState.hasView, true, "Create/destroy inverted list order must fetch surviving session view!");
    assert.ok(concurrencyCheck.cdState.cdSurvStatus >= 1, "Create/destroy inverted list order must sync surviving program_status!");
    assert.equal(concurrencyCheck.syncRpcCount, 2, "Overlapping syncs must coalesce to 1 initial RPC + 1 bounded overflow resync!");
    assert.ok(concurrencyCheck.trackCap <= 64, `pendingProgramStatusSync IDs must stay <= 64, got ${concurrencyCheck.trackCap}`);
    assert.equal(concurrencyCheck.stateAfterOverflowResync, "waiting", "Overflow resync must recover untouched blocked root!");
    assert.deepEqual(concurrencyCheck.keysAfterOverflowResync, [""], "Cleared build/test subtree must stay absent!");
    assert.equal(concurrencyCheck.ghostPruned, true, "_pruneOrphanPanes must delete orphan pendingProgramStatusSync entries!");
    assert.equal(concurrencyCheck.preloadedStatusCount, 1, "Preloaded survivor view must still sync initial program_status!");
    assert.equal(concurrencyCheck.preloadedState, "waiting", "Preloaded survivor view must apply blocked status!");
    assert.equal(concurrencyCheck.dblBlocked.calls, 2, "Double overflow must stay bounded at 2 RPCs (1 initial + 1 retry)!");
    assert.equal(concurrencyCheck.dblBlocked.state, "waiting", "Second overflow must NOT erase live blocked root!");
    assert.equal(concurrencyCheck.dblBlocked.markedSynced, false, "Second overflow must NOT mark block synced!");
    assert.equal(concurrencyCheck.dblRemoved.calls, 2);
    assert.equal(concurrencyCheck.dblRemoved.state, "idle", "Second overflow must NOT resurrect removed root!");
    assert.equal(concurrencyCheck.dblRemoved.markedSynced, false);
    assert.equal(concurrencyCheck.pendingAfterSpam, 0, "pendingProgramStatusSync must stay 0 after startup completes!");
    assert.equal(concurrencyCheck.liveAfterRejectedBlob, "LIVE-OK", "Rejected blob_read mid-OSC must emit CAN so live text renders!");
    assert.equal(concurrencyCheck.activityAfterOnReady, 0, "onReady must clear stale activity/progress entries on reconnect!");
    assert.equal(concurrencyCheck.activityAfterConnect, 0, "connectTarget() must clear stale activity/progress entries!");
    assert.deepEqual(gwErrors, [], `Gateway mode page/console errors: ${gwErrors.join("; ")}`);
    await gwPage.close();
    await mobilePage.close();
  });

  await runStep("11. Non-fullscreen foreign-owned viewport pan, TUI auto-follow, SGR/CopyMode/Canvas2D/DPR, axe & Take Control", async () => {
    const panPage = await browser.newPage({ viewport: { width: 1200, height: 500 } });
    const panErrors = [];
    panPage.on("pageerror", (err) => panErrors.push(err.message));
    panPage.on("console", (msg) => {
      if (msg.type() === "error" && !nativeSelectDiagnostic(msg)) panErrors.push(msg.text());
    });
    await panPage.goto(`http://127.0.0.1:${port}/web/standalone/index.html?mode=mock`, { waitUntil: "networkidle" });
    await panPage.waitForSelector(".rr-pane-canvas");

    assert.deepEqual(await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      const pane = app.panes.get(app.focusedBlockId);
      app.fitAllVisiblePanes();
      app.renderFrame();
      app.fitAllVisiblePanes();
      const idle = pane.dirty;
      pane.renderer.invalidate();
      app.fitAllVisiblePanes();
      return [idle, pane.dirty];
    }), [false, true], "Unchanged fit skips a redraw but explicit invalidation still paints");

    // 1) Vertical-only overflow (50x46) across a wide->narrow browser shrink MUST NOT spawn a phantom horizontal scrollbar.
    await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      const sid = app.activeSessionId;
      const bid = app.focusedBlockId;
      const pane = app.panes.get(bid);
      // Set foreign owner on mock server & view so real Take Control RPC works later.
      const mockSess = app.transport.sessionsByTarget.get(app.transport.activeTarget).find((s) => s.session_id === sid);
      const found = app.transport._findBlockInSession(mockSess, bid);
      found.block.owner = "client:foreign-fullscreen";
      const viewBlk = app.views.get(sid).windows[0].layers[0].blocks.find((b) => b.block_id === bid);
      viewBlk.owner = "client:foreign-fullscreen";
      app._updatePaneHeaders();
      app._handleBlockLifecycle({ type: "block.geometry", block_id: bid, cols: 50, rows: 46 });
      app._handlePtyOutput(bid, new TextEncoder().encode("\x1b[?25h\x1b[2J\x1b[3;1H$ top-prompt"));
    });
    // A local font change must not resize a terminal owned by a different client.
    assert.deepEqual(await panPage.evaluate(() => {
      const slot = window.__rexRuneApp;
      const pane = slot.panes.get(slot.focusedBlockId);
      const original = slot.settings.fontWeight;
      slot._updateSettings({ fontWeight: 500 });
      slot.fitAllVisiblePanes();
      slot.renderFrame();
      slot.fitAllVisiblePanes();
      const result = [pane.renderer.weight, pane.cols, pane.rows, pane.remoteCols, pane.remoteRows, pane.dirty];
      slot._updateSettings({ fontWeight: original });
      return result;
    }), [500, 50, 46, 50, 46, false]);
    await panPage.setViewportSize({ width: 820, height: 500 });
    await panPage.waitForTimeout(80);
    const shrinkAndVisibleShell = await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      const bid = app.focusedBlockId;
      const pane = app.panes.get(bid);
      const vp = pane.viewportEl;
      const cRect = pane.canvas.getBoundingClientRect();
      const topAtOpen = vp.scrollTop;
      app.fitAllVisiblePanes();
      const topAfterRefit = vp.scrollTop;

      // Move visible cursor to row 42 -> must follow downward; then clear to row 0 -> must follow upward!
      app._handlePtyOutput(bid, new TextEncoder().encode("\x1b[43;1H$ bottom-prompt"));
      const topAtBottomCursor = vp.scrollTop;
      const maxY = vp.scrollHeight - vp.clientHeight;
      app._handlePtyOutput(bid, new TextEncoder().encode("\x1b[2J\x1b[1;1H$ cleared-prompt"));
      const topAfterClear = vp.scrollTop;

      return {
        vertOnlyMaxX: vp.scrollWidth - vp.clientWidth,
        vertOnlyMaxY: maxY,
        canvasHeightMatchesClient: Math.abs(cRect.height - vp.clientHeight) <= 1.5,
        topAtOpen,
        topAfterRefit,
        topAtBottomCursor,
        topAfterClear,
      };
    });
    assert.equal(shrinkAndVisibleShell.vertOnlyMaxX, 0, `Shrunk vertical-only pane must not create phantom horiz scrollbar (got ${shrinkAndVisibleShell.vertOnlyMaxX})`);
    assert.ok(shrinkAndVisibleShell.vertOnlyMaxY > 100, "Vertical-only pane must pan vertically");
    assert.equal(shrinkAndVisibleShell.canvasHeightMatchesClient, true, "Canvas height must match viewport clientHeight after shrink");
    assert.equal(shrinkAndVisibleShell.topAtOpen, 0, "Visible-cursor shell at row 2 must open at scrollTop=0 (not blank bottom)");
    assert.equal(shrinkAndVisibleShell.topAfterRefit, 0, "Refit must keep row-2 shell prompt at scrollTop=0");
    assert.ok(shrinkAndVisibleShell.topAtBottomCursor >= shrinkAndVisibleShell.vertOnlyMaxY - 4, "Visible cursor reaching row 42 must auto-follow to bottom");
    assert.equal(shrinkAndVisibleShell.topAfterClear, 0, "Clearing screen back to row 0 must auto-follow upward to scrollTop=0");

    // 2) Fullscreen foreign TUI (220x46, hidden cursor) via REAL _handlePtyOutput (no manual snapBottom call!)
    await panPage.setViewportSize({ width: 920, height: 500 });
    await panPage.waitForTimeout(80);
    const tuiInit = await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      const bid = app.focusedBlockId;
      const pane = app.panes.get(bid);
      app._handleBlockLifecycle({ type: "block.geometry", block_id: bid, cols: 220, rows: 46 });
      app._handlePtyOutput(
        bid,
        new TextEncoder().encode("\x1b[?25l\x1b[2J\x1b[1;1HTOP_HEADER\x1b[46;1HCHAT_INPUT_BAR \x1b]8;;https://example.com/bottom\x07BOTTOM_LINK\x1b]8;;\x07"),
      );
      const vp = pane.viewportEl;
      const maxY = vp.scrollHeight - vp.clientHeight;
      const maxX = vp.scrollWidth - vp.clientWidth;
      // Sample automatic bottom snap BEFORE any manual scroll manipulation!
      const autoSnappedTop = vp.scrollTop;
      const autoSnappedPanY = pane.renderer.panY;

      // Test native-scroll vs streaming output race (scrollTop moved directly BEFORE async scroll event!)
      vp.scrollTop = 0;
      app._handlePtyOutput(bid, new TextEncoder().encode("\x1b[45;1HSTREAM_TICK"));
      const scrollAfterRace = vp.scrollTop;
      const followAfterRace = pane.panFollowBottom;

      // Scroll back to bottom via native scroll event
      vp.scrollTop = maxY;
      vp.dispatchEvent(new Event("scroll"));

      const cRect = pane.canvas.getBoundingClientRect();
      const pad = pane.renderer.paddingPx ?? 8;
      const cw = pane.renderer.cellCssW;
      const ch = pane.renderer.cellCssH;
      // Screen coords of "CHAT_INPUT" (row 45, col 0..9) and "BOTTOM_LINK" (row 45, col 15..25)
      const row45Y = cRect.top + (pad + 45 * ch + ch * 0.5) - pane.renderer.panY;
      const linkX = cRect.left + (pad + 17 * cw) - pane.renderer.panX;
      const selStartX = cRect.left + (pad + 0.2 * cw) - pane.renderer.panX;
      const selEndX = cRect.left + (pad + 10 * cw) - pane.renderer.panX;

      return {
        isPannable: vp.classList.contains("is-pannable"),
        maxX,
        maxY,
        autoSnappedTop,
        autoSnappedPanY,
        scrollAfterRace,
        followAfterRace,
        followRestoredByScrollEvent: pane.panFollowBottom,
        row45Y,
        linkX,
        selStartX,
        selEndX,
        canvasTop: cRect.top,
        canvasLeft: cRect.left,
      };
    });
    assert.equal(tuiInit.isPannable, true, "Oversized foreign pane must activate .is-pannable");
    assert.ok(tuiInit.maxX > 100 && tuiInit.maxY > 100, `Expected 2D pan extents, got ${tuiInit.maxX}x${tuiInit.maxY}`);
    assert.ok(tuiInit.autoSnappedTop >= tuiInit.maxY - 4, `Hidden-cursor TUI must auto-snap scrollTop to bottom (${tuiInit.autoSnappedTop} vs ${tuiInit.maxY})`);
    assert.ok(tuiInit.autoSnappedPanY >= tuiInit.maxY - 4, "Hidden-cursor TUI must auto-snap renderer panY to bottom via real _handlePtyOutput");
    assert.equal(tuiInit.scrollAfterRace, 0, "Native scroll before async scroll event must NOT be yanked back by streaming output");
    assert.equal(tuiInit.followAfterRace, false, "Native scroll race must disable panFollowBottom immediately");
    assert.equal(tuiInit.followRestoredByScrollEvent, true, "Native scroll event to bottom must restore panFollowBottom");

    // 3) Real mouse hover on OSC 8 link at row 45 -> pan up hides stale tooltip -> pan back down -> real drag-selection
    await panPage.mouse.move(tuiInit.linkX, tuiInit.row45Y);
    const linkTipVisible = await panPage.evaluate(() => {
      const tip = document.querySelector(".rr-pane .rr-link-tip");
      return tip && !tip.hidden ? tip.textContent : "";
    });
    assert.ok(linkTipVisible.includes("https://example.com/bottom"), `Expected bottom OSC 8 link tip while panned, got "${linkTipVisible}"`);

    const wheelChecks = await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      const pane = app.panes.get(app.focusedBlockId);
      const vp = pane.viewportEl;
      const maxY = vp.scrollHeight - vp.clientHeight;
      pane.canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -220, deltaMode: 0, cancelable: true, bubbles: true }));
      const tipHiddenAfterPan = pane.linkTipEl.hidden;
      const scrollAfterUp = vp.scrollTop;
      const followPausedAfterUp = pane.panFollowBottom;
      pane.canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: 600, deltaMode: 0, cancelable: true, bubbles: true }));
      return {
        tipHiddenAfterPan,
        scrollAfterUp,
        followPausedAfterUp,
        scrollAfterDown: vp.scrollTop,
        followRestoredAfterDown: pane.panFollowBottom,
        maxY,
      };
    });
    assert.equal(wheelChecks.tipHiddenAfterPan, true, "Panning must immediately hide stale OSC 8 tooltip");
    assert.ok(wheelChecks.scrollAfterUp < wheelChecks.maxY - 50, "Wheel UP must pan upward");
    assert.equal(wheelChecks.followPausedAfterUp, false, "Wheel UP must pause bottom auto-follow");
    assert.ok(Math.abs(wheelChecks.scrollAfterDown - wheelChecks.maxY) <= 4, "Wheel DOWN must return to bottom");
    assert.equal(wheelChecks.followRestoredAfterDown, true, "Wheel DOWN to bottom must restore auto-follow");

    // Real Chromium mouse drag-selection on bottom panned row 45
    await panPage.mouse.move(tuiInit.selStartX, tuiInit.row45Y);
    await panPage.mouse.down();
    await panPage.mouse.move(tuiInit.selEndX, tuiInit.row45Y);
    await panPage.mouse.up();
    const draggedText = await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      const pane = app.panes.get(app.focusedBlockId);
      const sel = app.wasm.selectedText(pane.handle);
      app.wasm.clearSelection(pane.handle);
      return sel;
    });
    assert.ok(draggedText.includes("CHAT_INPUT"), `Real mouse drag-select while panned must capture bottom text, got "${draggedText}"`);

    // 4) SGR mouse tracking while panned to top: mouse motion/click MUST NOT snap viewport to bottom,
    //    AND pure horizontal wheel at scrollLeft=0 MUST NOT emit SGR wheel-down or scroll WASM history!
    await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      const bid = app.focusedBlockId;
      const pane = app.panes.get(bid);
      app._handlePtyOutput(bid, new TextEncoder().encode("\x1b[?1003h\x1b[?1006h"));
      pane.canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -2000, deltaMode: 0, cancelable: true, bubbles: true }));
      window.__sgrCaptured = [];
      window.__origSendInput = app.transport.sendInput.bind(app.transport);
      app.transport.sendInput = (b, d) => {
        window.__sgrCaptured.push(d);
        return window.__origSendInput(b, d);
      };
    });
    await panPage.mouse.move(tuiInit.canvasLeft + 24, tuiInit.canvasTop + 20);
    await panPage.mouse.down();
    await panPage.mouse.up();
    const sgrCheck = await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      const bid = app.focusedBlockId;
      const pane = app.panes.get(bid);
      const vp = pane.viewportEl;
      const topAfterClick = vp.scrollTop;
      const sentBeforeHoriz = [...window.__sgrCaptured];
      window.__sgrCaptured = [];
      pane.canvas.dispatchEvent(new WheelEvent("wheel", { deltaX: -60, deltaY: 0, deltaMode: 0, cancelable: true, bubbles: true }));
      const sentOnHorizEdge = [...window.__sgrCaptured];
      const wasmOffAfterHoriz = app.wasm.viewportOffset(pane.handle);
      app.transport.sendInput = window.__origSendInput;
      app._handlePtyOutput(bid, new TextEncoder().encode("\x1b[?1003l\x1b[?1006l"));
      return { topAfterClick, sentBeforeHoriz, sentOnHorizEdge, wasmOffAfterHoriz };
    });
    assert.equal(sgrCheck.topAfterClick, 0, "SGR mouse move/click while panned to top must NOT snap viewport to bottom");
    const sgrPress = sgrCheck.sentBeforeHoriz.find((s) => /^\x1b\[<0;\d+;\d+M$/.test(s));
    const sgrRelease = sgrCheck.sentBeforeHoriz.find((s) => /^\x1b\[<0;\d+;\d+m$/.test(s));
    assert.ok(sgrPress && sgrRelease, `Expected SGR press+release, got ${JSON.stringify(sgrCheck.sentBeforeHoriz)}`);
    assert.equal(sgrPress.slice(0, -1), sgrRelease.slice(0, -1), `Stationary SGR click must land on same cell (${sgrPress} vs ${sgrRelease})`);
    assert.deepEqual(sgrCheck.sentOnHorizEdge, [], `Horizontal wheel at scrollLeft=0 must NOT emit SGR vertical wheel, got ${JSON.stringify(sgrCheck.sentOnHorizEdge)}`);
    assert.equal(sgrCheck.wasmOffAfterHoriz, 0, "Horizontal wheel at scrollLeft=0 must NOT scroll WASM history");

    // 5) Keyboard typing while scrolled up snaps cleanly back to bottom
    await panPage.keyboard.type("a");
    const scrollAfterType = await panPage.evaluate(() => {
      const pane = window.__rexRuneApp.panes.get(window.__rexRuneApp.focusedBlockId);
      const vp = pane.viewportEl;
      return { top: vp.scrollTop, maxY: vp.scrollHeight - vp.clientHeight };
    });
    assert.ok(Math.abs(scrollAfterType.top - scrollAfterType.maxY) <= 4, "Typing into scrolled-up foreign TUI must reveal bottom immediately");

    // 6) Bottom-following TUI MUST survive same-tab _renderStage() AND tab switch away/back without losing bottom follow (R2-P1-1 / F-2-1)!
    const bottomStageCheck = await panPage.evaluate(async () => {
      const app = window.__rexRuneApp;
      const bid = app.focusedBlockId;
      const pane = app.panes.get(bid);
      const vp = pane.viewportEl;
      // Two back-to-back _renderStage calls before fitAllVisiblePanes microtask (R2-P2-1)
      app._renderStage();
      app._renderStage();
      await Promise.resolve();
      await Promise.resolve();
      app._handlePtyOutput(bid, new TextEncoder().encode("\x1b[46;1HAFTER_STAGE_RERENDER"));
      return {
        topAfterStage: vp.scrollTop,
        maxY: vp.scrollHeight - vp.clientHeight,
        followAfterStage: pane.panFollowBottom,
      };
    });
    assert.ok(bottomStageCheck.topAfterStage >= bottomStageCheck.maxY - 4, `Same-tab _renderStage must keep bottom-following TUI at bottom (${bottomStageCheck.topAfterStage} vs ${bottomStageCheck.maxY})`);
    assert.equal(bottomStageCheck.followAfterStage, true, "Same-tab _renderStage must preserve panFollowBottom=true");

    await panPage.locator(".rr-tab .rr-tab-main").nth(1).click();
    await panPage.waitForTimeout(60);
    await panPage.locator(".rr-tab .rr-tab-main").nth(0).click();
    await panPage.waitForTimeout(80);
    const bottomTabSwitchCheck = await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      const bid = app.focusedBlockId;
      const pane = app.panes.get(bid);
      const vp = pane.viewportEl;
      app._handlePtyOutput(bid, new TextEncoder().encode("\x1b[46;1HAFTER_TAB_RETURN"));
      return {
        topAfterTabReturn: vp.scrollTop,
        maxY: vp.scrollHeight - vp.clientHeight,
        followAfterTabReturn: pane.panFollowBottom,
      };
    });
    assert.ok(bottomTabSwitchCheck.topAfterTabReturn >= bottomTabSwitchCheck.maxY - 4, `Returning to bottom-following TUI tab must stay at bottom (${bottomTabSwitchCheck.topAfterTabReturn} vs ${bottomTabSwitchCheck.maxY})`);
    assert.equal(bottomTabSwitchCheck.followAfterTabReturn, true, "Returning to bottom-following TUI tab must keep panFollowBottom=true");

    // 7) Copy Mode `gg` cursor reveal via REAL keyboard events + resize stability
    await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      app._enterCopyMode(app.focusedBlockId);
    });
    await panPage.keyboard.press("g");
    await panPage.keyboard.press("g");
    const copyModeCheck = await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      const pane = app.panes.get(app.focusedBlockId);
      const vp = pane.viewportEl;
      const topAfterGG = vp.scrollTop;
      app.fitAllVisiblePanes();
      const topAfterResize = vp.scrollTop;
      return { topAfterGG, topAfterResize };
    });
    await panPage.keyboard.press("Escape");
    assert.equal(copyModeCheck.topAfterGG, 0, "Real Copy Mode `gg` keypresses must reveal top row");
    assert.equal(copyModeCheck.topAfterResize, 0, "Refit in Copy Mode at row 0 must NOT yank back to bottom");

    // 8) Tab switch preserves manual mid-scroll pan + Canvas2D fallback preserves mid-scroll pan + DPR sync
    const midScrollBeforeSwitch = await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      const pane = app.panes.get(app.focusedBlockId);
      const vp = pane.viewportEl;
      const maxY = vp.scrollHeight - vp.clientHeight;
      const mid = Math.round(maxY * 0.45);
      pane.canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: mid, deltaMode: 0, cancelable: true, bubbles: true }));
      return vp.scrollTop;
    });
    await panPage.locator(".rr-tab .rr-tab-main").nth(1).click();
    await panPage.waitForTimeout(60);
    await panPage.locator(".rr-tab .rr-tab-main").nth(0).click();
    await panPage.waitForTimeout(80);
    const tabSwitchAndCanvas2D = await panPage.evaluate(() => {
      const app = window.__rexRuneApp;
      const pane = app.panes.get(app.focusedBlockId);
      const vp = pane.viewportEl;
      const restoredTop = vp.scrollTop;

      // Canvas2D fallback while mid-scrolled (panFollowBottom === false) MUST retain mid-scroll panY
      app._fallbackPaneToCanvas2D(pane);
      const canvas2dPanY = pane.renderer.panY;
      const canvas2dHit = pane.renderer.pointToCell(20, 20);

      // DPR change refreshes spacer metrics on the very first fit pass
      const origDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
      app.fitAllVisiblePanes();
      const gridAt2x = pane.renderer.getGridCssSize(pane.cols, pane.rows);
      const spacerHAt2x = vp.scrollHeight;
      if (origDpr) Object.defineProperty(window, "devicePixelRatio", origDpr);
      else delete window.devicePixelRatio;
      app.fitAllVisiblePanes();

      return {
        restoredTop,
        canvas2dPanY,
        canvas2dHit,
        dprSyncedFirstPass: Math.abs(spacerHAt2x - gridAt2x.height) <= 2,
      };
    });
    assert.ok(Math.abs(tabSwitchAndCanvas2D.restoredTop - midScrollBeforeSwitch) <= 6, `Tab switch must preserve manual pan (${tabSwitchAndCanvas2D.restoredTop} vs ${midScrollBeforeSwitch})`);
    assert.ok(Math.abs(tabSwitchAndCanvas2D.canvas2dPanY - midScrollBeforeSwitch) <= 6, `Canvas2D fallback must preserve mid-scroll panY (${tabSwitchAndCanvas2D.canvas2dPanY} vs ${midScrollBeforeSwitch})`);
    assert.ok(tabSwitchAndCanvas2D.canvas2dHit.row >= 5, `Canvas2D hit-test while mid-scrolled must include panY, got row ${tabSwitchAndCanvas2D.canvas2dHit.row}`);
    assert.equal(tabSwitchAndCanvas2D.dprSyncedFirstPass, true, "DPR change must update spacer height on the very first fit pass");

    // 9) axe-core accessibility check while .is-pannable is active
    await panPage.addScriptTag({ url: `http://127.0.0.1:${port}/__e2e__/axe.min.js` });
    const panAxe = await panPage.evaluate(async () => {
      const res = await window.axe.run(document.body);
      return res.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => `${v.id}: ${v.help}`);
    });
    assert.deepEqual(panAxe, [], `axe-core violations while pannable: ${panAxe.join("; ")}`);

    // 10) Click the REAL "Take control" button -> real session.own_block + session.view + block.method(resize) convergence!
    const takeBtn = panPage.locator(".rr-pane-header .rr-btn.warn", { hasText: "Take control" });
    await takeBtn.waitFor({ state: "visible", timeout: 5000 });
    await takeBtn.click();
    await takeBtn.waitFor({ state: "hidden", timeout: 5000 });

    const afterTake = await panPage.evaluate(async () => {
      const app = window.__rexRuneApp;
      const bid = app.focusedBlockId;
      const pane = app.panes.get(bid);
      const vp = pane.viewportEl;
      const isPannable = vp.classList.contains("is-pannable");
      const rows = pane.rows;
      const panY = pane.renderer.panY;

      // Verify late stale blockResize RPC resolution cannot clobber newer foreign geometry (S4-07 / S1-P2-3)!
      let resolveStaleResize;
      const origRpc = app._rpc.bind(app);
      app._rpc = (req) => {
        if (req.method === "block.method" && req.payload?.method === "resize") {
          return new Promise((r) => { resolveStaleResize = () => r({}); });
        }
        return origRpc(req);
      };
      app.fitAllVisiblePanes(true);
      const viewBlk = app.views.get(app.activeSessionId).windows[0].layers[0].blocks.find((b) => b.block_id === bid);
      viewBlk.owner = "client:foreign-again";
      app._handleBlockLifecycle({ type: "block.apc", block_id: bid, sub_gen: app.subGens.get(bid), apc: { type: "resize", cols: 220, rows: 46 } });
      resolveStaleResize?.();
      await Promise.resolve();
      await Promise.resolve();
      app._rpc = origRpc;
      app.fitAllVisiblePanes();

      return {
        isPannable,
        rows,
        panY,
        remoteAfterStaleAck: { cols: pane.remoteCols, rows: pane.remoteRows },
        paneRowsAfterStaleAck: pane.rows,
      };
    });
    assert.equal(afterTake.isPannable, false, "Clicking Take control must remove .is-pannable and refit to browser window");
    assert.ok(afterTake.rows < 35, `Expected refitted rows < 35 in 500px window, got ${afterTake.rows}`);
    assert.equal(afterTake.panY, 0, "Taking control must reset panY to 0");
    assert.deepEqual(afterTake.remoteAfterStaleAck, { cols: 220, rows: 46 }, "Late stale blockResize ack must NOT clobber newer foreign geometry");
    assert.equal(afterTake.paneRowsAfterStaleAck, 46, "Pane rows must stay 46 after late stale ack");
    assert.deepEqual(panErrors, [], `Pan E2E errors: ${panErrors.join("; ")}`);
    await panPage.close();
  });

  await runStep("12. Mobile iPhone 390x844 touch scrolling: WASM scrollback, SGR TUI wheel, 2D foreign pan, inertia & tap focus", async () => {
    const touchCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: !firefox,
    });
    const touchPage = await touchCtx.newPage();
    const touchErrors = [];
    touchPage.on("pageerror", (err) => touchErrors.push(err.message));
    touchPage.on("console", (msg) => {
      if (msg.type() === "error" && !nativeSelectDiagnostic(msg)) touchErrors.push(msg.text());
    });
    await touchPage.goto(`http://127.0.0.1:${port}/web/standalone/index.html?mode=mock`, { waitUntil: "networkidle" });
    await touchPage.waitForSelector(".rr-pane-canvas");

    const touchRes = await touchPage.evaluate(async () => {
      const app = window.__rexRuneApp;
      const sid = app.activeSessionId;
      const bid = app.focusedBlockId;
      const pane = app.panes.get(bid);
      const canvas = pane.canvas;
      const vp = pane.viewportEl;

      const touchAction = getComputedStyle(canvas).touchAction;

      const dispatchTouch = (type, x, y, count = 1) => {
        const point = (identifier, clientX) => ({ identifier, target: canvas, clientX, clientY: y, pageX: clientX, pageY: y });
        const pt = point(1, x);
        const touches = type === "touchend" ? [] : count === 2 ? [pt, point(2, x + 30)] : [pt];
        let event;
        try {
          event = new TouchEvent(type, { bubbles: true, cancelable: true,
            touches: touches.map(t => new Touch(t)), targetTouches: touches.map(t => new Touch(t)), changedTouches: [new Touch(pt)] });
        } catch {
          // WebKit exposes Touch but disallows construction. Keep the same
          // coordinates and event phases. Suite 13 also uses native taps.
          event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches, targetTouches: touches, changedTouches: [pt] });
        }
        canvas.dispatchEvent(event);
      };

      const dragFinger = async (x0, y0, x1, y1, steps = 6) => {
        dispatchTouch("touchstart", x0, y0);
        for (let i = 1; i <= steps; i++) {
          await new Promise((r) => setTimeout(r, 12));
          dispatchTouch("touchmove", x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps);
        }
        dispatchTouch("touchend", x1, y1);
      };

      const rect = canvas.getBoundingClientRect();
      const midX = rect.left + rect.width * 0.5;
      const midY = rect.top + rect.height * 0.5;

      // 1) Owned mobile pane with 120 lines of scrollback: finger swipe DOWN scrolls UP into history, swipe UP returns to live bottom!
      let bulk = "";
      for (let i = 1; i <= 120; i++) bulk += `line-${i}\r\n`;
      app._handlePtyOutput(bid, new TextEncoder().encode(bulk));
      const offBefore = app.wasm.viewportOffset(pane.handle);
      await dragFinger(midX, midY - 80, midX, midY + 120, 6);
      const offAfterSwipeDown = app.wasm.viewportOffset(pane.handle);
      await new Promise((r) => setTimeout(r, 180));
      const offAfterInertia = app.wasm.viewportOffset(pane.handle);
      // Swipe UP strongly to return back to live bottom (viewportOffset === 0)
      await dragFinger(midX, midY + 180, midX, midY - 260, 8);
      await new Promise((r) => setTimeout(r, 220));
      const offAfterSwipeUp = app.wasm.viewportOffset(pane.handle);

      // 2) Owned mobile pane running SGR mouse-tracking TUI (?1003h ?1006h): finger swipe emits SGR wheel 64 (up) and 65 (down)!
      app._handlePtyOutput(bid, new TextEncoder().encode("\x1b[?1003h\x1b[?1006h"));
      const sgrSent = [];
      const origSend = app.transport.sendInput.bind(app.transport);
      app.transport.sendInput = (b, d) => { sgrSent.push(d); return origSend(b, d); };
      await dragFinger(midX, midY - 60, midX, midY + 60, 4);
      const sgrUp = sgrSent.filter((s) => /^\x1b\[<64;\d+;\d+M$/.test(s)).length;
      sgrSent.length = 0;
      await dragFinger(midX, midY + 60, midX, midY - 60, 4);
      const sgrDown = sgrSent.filter((s) => /^\x1b\[<65;\d+;\d+M$/.test(s)).length;
      app.transport.sendInput = origSend;
      app._handlePtyOutput(bid, new TextEncoder().encode("\x1b[?1003l\x1b[?1006l"));

      // 3) 2-finger pinch must NOT scroll or focus IME, and tap-to-stop-inertia must NOT focus IME!
      app.imeEl.blur();
      const offBeforePinch = app.wasm.viewportOffset(pane.handle);
      dispatchTouch("touchstart", midX, midY, 2);
      dispatchTouch("touchmove", midX, midY + 80, 2);
      dispatchTouch("touchend", midX, midY + 80, 1);
      const pinchDidNotScrollOrFocus =
        app.wasm.viewportOffset(pane.handle) === offBeforePinch && document.activeElement !== app.imeEl;

      // Flick to start inertia, then tap immediately to halt coasting -> must NOT focus IME!
      await dragFinger(midX, midY - 80, midX, midY + 120, 4);
      app.imeEl.blur();
      dispatchTouch("touchstart", midX, midY);
      dispatchTouch("touchend", midX, midY);
      const stopTapDidNotFocusIme = document.activeElement !== app.imeEl;
      app.wasm.scrollToBottom(pane.handle);

      // 4) Foreign-owned oversized 243x65 TUI on iPhone 390x844:
      //    opens at bottom chat bar, finger drags pan vertically & horizontally, and returns cleanly to bottom!
      const viewBlk = app.views.get(sid).windows[0].layers[0].blocks.find((b) => b.block_id === bid);
      viewBlk.owner = "client:foreign-desktop";
      app._handleBlockLifecycle({ type: "block.geometry", block_id: bid, cols: 243, rows: 65 });
      app._handlePtyOutput(bid, new TextEncoder().encode("\x1b[?25l\x1b[65;1HCHAT_INPUT_BAR_IPHONE"));
      const maxY = vp.scrollHeight - vp.clientHeight;
      const maxX = vp.scrollWidth - vp.clientWidth;
      const foreignStartTop = vp.scrollTop;

      // Finger swipe DOWN (scrolls up toward row 0) + swipe LEFT (pans right across columns)
      await dragFinger(midX + 80, midY - 120, midX - 80, midY + 120, 6);
      await new Promise((r) => setTimeout(r, 120));
      const foreignAfterPanTop = vp.scrollTop;
      const foreignAfterPanLeft = vp.scrollLeft;
      const foreignPanYRenderer = pane.renderer.panY;
      const foreignFollowPaused = pane.panFollowBottom;

      // Finger swipe UP (returns all the way to bottom chat bar!)
      await dragFinger(midX, midY + 200, midX, midY - 260, 8);
      await new Promise((r) => setTimeout(r, 260));
      const foreignBackAtBottom = vp.scrollTop;
      const foreignFollowRestored = pane.panFollowBottom;

      return {
        touchAction,
        offBefore,
        offAfterSwipeDown,
        offAfterInertia,
        offAfterSwipeUp,
        sgrUp,
        sgrDown,
        pinchDidNotScrollOrFocus,
        stopTapDidNotFocusIme,
        maxX,
        maxY,
        foreignStartTop,
        foreignAfterPanTop,
        foreignAfterPanLeft,
        foreignPanYRenderer,
        foreignFollowPaused,
        foreignBackAtBottom,
        foreignFollowRestored,
        tapX: midX,
        tapY: midY,
      };
    });

    // Real Playwright touchscreen.tap() exercises the full browser touchstart -> touchend -> mousedown -> mouseup pipeline!
    await touchPage.evaluate(() => window.__rexRuneApp.imeEl.blur());
    await touchPage.touchscreen.tap(touchRes.tapX, touchRes.tapY);
    const imeFocusedAfterRealTap = await touchPage.evaluate(() => document.activeElement === window.__rexRuneApp.imeEl);

    assert.equal(touchRes.touchAction, "pinch-zoom", "Canvas must set touch-action: pinch-zoom to prevent page bounce while keeping 2-finger zoom");
    assert.equal(touchRes.offBefore, 0, "Starts at live bottom");
    assert.ok(touchRes.offAfterSwipeDown >= 5, `Finger swipe down must scroll UP into WASM scrollback, got ${touchRes.offAfterSwipeDown}`);
    assert.ok(touchRes.offAfterInertia > touchRes.offAfterSwipeDown, `Touch inertia must coast strictly farther (${touchRes.offAfterInertia} vs ${touchRes.offAfterSwipeDown})`);
    assert.ok(touchRes.offAfterSwipeUp < touchRes.offAfterInertia, `Finger swipe up must scroll back toward bottom (${touchRes.offAfterSwipeUp} vs ${touchRes.offAfterInertia})`);
    assert.ok(touchRes.sgrUp >= 2, `Finger swipe down in SGR mouse mode must emit wheel-up (64), got ${touchRes.sgrUp}`);
    assert.ok(touchRes.sgrDown >= 2, `Finger swipe up in SGR mouse mode must emit wheel-down (65), got ${touchRes.sgrDown}`);
    assert.equal(touchRes.pinchDidNotScrollOrFocus, true, "Two-finger pinch must not scroll terminal or focus IME");
    assert.equal(touchRes.stopTapDidNotFocusIme, true, "Tapping to halt inertia coasting must not pop open mobile keyboard");
    assert.equal(imeFocusedAfterRealTap, true, "Real Playwright touchscreen.tap() must keep IME sink focused after synthetic mousedown/mouseup");
    assert.ok(touchRes.maxX > 200 && touchRes.maxY > 50, `Expected oversized foreign 243x65 extents on iPhone, got ${touchRes.maxX}x${touchRes.maxY}`);
    assert.ok(Math.abs(touchRes.foreignStartTop - touchRes.maxY) <= 4, "Oversized foreign TUI on iPhone must open at bottom chat bar");
    assert.ok(touchRes.foreignAfterPanTop < touchRes.maxY - 30, "Finger swipe down on foreign pane must pan upward");
    assert.ok(touchRes.foreignAfterPanLeft > 30, "Finger swipe left on foreign pane must pan horizontally");
    assert.ok(Math.abs(touchRes.foreignPanYRenderer - touchRes.foreignAfterPanTop) <= 4, "WebGL2 panY must stay synced during touch pan");
    assert.equal(touchRes.foreignFollowPaused, false, "Swiping down on foreign pane must pause auto-follow");
    assert.ok(Math.abs(touchRes.foreignBackAtBottom - touchRes.maxY) <= 4, "Swiping back up must reach bottom chat bar on iPhone");
    assert.equal(touchRes.foreignFollowRestored, true, "Swiping back to bottom must restore auto-follow");
    assert.deepEqual(touchErrors, [], `iPhone touch E2E errors: ${touchErrors.join("; ")}`);
    await touchCtx.close();
  });

}

try {
  if (!process.argv.includes("--keyboard")) {
    if (!workspaceOnly) await runDesktopSuites();
    await runStep("Gateway slots isolate sockets, choices and close actions, and skip relay probes", () =>
      exerciseGatewaySlots(browser, port, { connections, probes, send: wsSendText }));
    await exerciseWorkspace(browser, port, runStep, assertZeroAxeViolations);
    await releaseWorkflows(browser, port, runStep, assertZeroAxeViolations);
  }
  if (!workspaceOnly) await runStep("13. Mobile terminal keyboard, viewport events, gestures, IME & settings", async () => {
    const desktop = await browser.newPage();
    await desktop.addInitScript(() => Object.defineProperty(navigator, "maxTouchPoints", { value: 5 }));
    await desktop.goto(`http://127.0.0.1:${port}/web/standalone/index.html?mode=mock`);
    await desktop.waitForSelector(".rr-pane-canvas");
    assert.equal(await desktop.locator(".rr-keybar").isHidden(), true, "Fine-pointer laptop keeps the bar hidden");
    await desktop.close();

    const iosCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: !firefox,
    });
    const iosPage = await iosCtx.newPage();
    const iosErrors = [];
    iosPage.on("pageerror", (err) => iosErrors.push(err.message));
    iosPage.on("console", (msg) => {
      if (msg.type() === "error" && !nativeSelectDiagnostic(msg)) iosErrors.push(msg.text());
    });
    await iosPage.addInitScript(() => {
      Object.defineProperty(window, "visualViewport", { configurable: true, value: Object.assign(new EventTarget(), {
        height: 844, width: 390, offsetTop: 0, scale: 1,
      }) });
      localStorage.setItem("rex-rune-web.settings.v1", JSON.stringify({ joystickRepeatDelayMs: 120, renderer: "canvas2d" }));
    });
    await iosPage.goto(`http://127.0.0.1:${port}/web/standalone/index.html?mode=mock`, { waitUntil: "networkidle" });
    await iosPage.waitForSelector(".rr-pane-canvas");

    const kb = id => iosPage.locator(`[data-rr-kb="${id}"]`);
    const focused = () => iosPage.evaluate(() => document.activeElement === window.__rexRuneApp.imeEl);
    await iosPage.locator(".rr-pane-canvas").first().tap();
    assert.ok(await focused(), "Terminal tap focuses the sink");
    await kb("esc").tap();
    assert.ok(await focused(), "Real WebKit/Chromium tap retains IME focus");

    const iosCheck = await iosPage.evaluate(async () => {
      const app = window.__rexRuneApp;
      const bid = app.focusedBlockId;
      const pane = app.panes.get(bid);
      const imeStyle = getComputedStyle(app.imeEl);
      const keyBarEl = document.querySelector(".rr-keybar");
      const rowsBeforeKb = pane.rows;

      // 1) Simulate iOS Safari software keyboard opening (visualViewport shrinks 844 -> 460 while innerHeight stays 844!)
      const vv = window.visualViewport;
      const resize = async (height, offsetTop = 0, scale = 1) => {
        const event = vv.height === height ? "scroll" : "resize";
        Object.assign(vv, { height, offsetTop, scale });
        vv.dispatchEvent(new Event(event));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
      };
      await resize(460);
      const rootRectKb = app.rootEl.getBoundingClientRect();
      const kbRect = keyBarEl.getBoundingClientRect();
      const kbClassOn = app.rootEl.classList.contains("is-kb-open");
      const rowsWithKb = pane.rows;

      await resize(460, 80);
      const driftBottom = keyBarEl.getBoundingClientRect().bottom;
      await resize(460, 80, 1.5);
      const pinching = !app.keyboardOpen && !app.rootEl.style.maxHeight;
      await resize(140);
      const shortBottom = keyBarEl.getBoundingClientRect().bottom;
      await resize(784);
      const rowsWithShortcutBar = pane.rows;
      app.rootEl.focus();
      await resize(784);
      const noFalseOpen = !app.keyboardOpen;
      await resize(844);
      const kbClassOff = !app.rootEl.classList.contains("is-kb-open");
      const rowsAfterDismiss = pane.rows;
      // 4) Capture PTY inputs from Key Bar buttons, sticky Ctrl/Alt (one-shot + double-tap lock), IME & Virtual Joystick
      const sent = [];
      const origSend = app.transport.sendInput.bind(app.transport);
      app.transport.sendInput = (b, d) => { sent.push(d); return origSend(b, d); };
      app.imeEl.focus({ preventScroll: true });

      const tapKb = (sel) => {
        const btn = document.querySelector(`[data-rr-kb="${sel}"]`);
        btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        btn.click();
      };

      tapKb("esc");
      tapKb("tab");
      tapKb("shift-tab");
      tapKb("ctrl-c");
      tapKb("sym-|");
      const imeStillFocused = document.activeElement === app.imeEl;

      // Sticky Ctrl one-shot + IME text "l" -> \x0c, then released!
      tapKb("ctrl");
      const ctrlArmed = document.querySelector('[data-rr-kb="ctrl"]').classList.contains("is-armed");
      app.imeEl.value = "l";
      app.imeEl.dispatchEvent(new InputEvent("input", { bubbles: true, data: "l", inputType: "insertText" }));
      const ctrlReleasedAfterOneShot = !document.querySelector('[data-rr-kb="ctrl"]').classList.contains("is-armed");

      // Sticky Ctrl double-tap lock + "a" -> \x01, "e" -> \x05, stays locked until 3rd tap!
      tapKb("ctrl");
      tapKb("ctrl");
      const ctrlLocked = document.querySelector('[data-rr-kb="ctrl"]').classList.contains("is-locked");
      app.imeEl.value = "a";
      app.imeEl.dispatchEvent(new InputEvent("input", { bubbles: true, data: "a", inputType: "insertText" }));
      app.imeEl.value = "e";
      app.imeEl.dispatchEvent(new InputEvent("input", { bubbles: true, data: "e", inputType: "insertText" }));
      const ctrlStillLocked = document.querySelector('[data-rr-kb="ctrl"]').classList.contains("is-locked");
      tapKb("ctrl");

      // Sticky Alt one-shot + IME text "b" -> \x1bb
      tapKb("alt");
      app.imeEl.value = "b";
      app.imeEl.dispatchEvent(new InputEvent("input", { bubbles: true, data: "b", inputType: "insertText" }));

      // iOS beforeinput Backspace & Return fallback
      app.imeEl.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "deleteContentBackward" }));
      app.imeEl.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertLineBreak" }));

      // Virtual Arrow Joystick drag UP -> emits ArrowUp + repeats while held -> stops cleanly on pointerup!
      const joy = document.querySelector('[data-rr-kb="joystick"]');
      const jr = joy.getBoundingClientRect();
      const jx = jr.left + jr.width / 2;
      const jy = jr.top + jr.height / 2;
      const sentBeforeJoy = sent.length;
      joy.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 7, clientX: jx, clientY: jy }));
      joy.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, pointerId: 7, clientX: jx, clientY: jy - 18 }));
      await new Promise((r) => setTimeout(r, 420));
      joy.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 7, clientX: jx, clientY: jy - 18 }));
      const joyEmitted = sent.slice(sentBeforeJoy);
      const countAtRelease = sent.length;
      await new Promise((r) => setTimeout(r, 180));
      const leakedAfterRelease = sent.length - countAtRelease;

      app.transport.sendInput = origSend;

      return {
        imeFontSize: imeStyle.fontSize,
        imePos: imeStyle.position,
        keyBarVisible: !keyBarEl.hidden,
        driftBottom, pinching, shortBottom, noFalseOpen, rowsBeforeKb,
        rowsWithKb,
        rowsWithShortcutBar,
        rowsAfterDismiss,
        rootHeightKb: Math.round(rootRectKb.height),
        kbBottom: Math.round(kbRect.bottom),
        kbClassOn,
        kbClassOff,
        imeStillFocused,
        sentBeforeJoyData: sent.slice(0, sentBeforeJoy),
        ctrlArmed,
        ctrlReleasedAfterOneShot,
        ctrlLocked,
        ctrlStillLocked,
        joyEmitted,
        leakedAfterRelease,
      };
    });

    assert.equal(iosCheck.driftBottom, 540);
    assert.equal(iosCheck.shortBottom, 140);
    assert.ok(iosCheck.pinching && iosCheck.noFalseOpen);
    assert.equal(iosCheck.imeFontSize, "16px", "IME sink must be 16px to prevent iOS Safari auto-zoom");
    assert.equal(iosCheck.imePos, "fixed", "IME sink must be position: fixed (0,0) to prevent iOS scroll jump");
    assert.equal(iosCheck.keyBarVisible, true, "Mobile touch device must auto-show Rex Key Bar");
    assert.equal(iosCheck.kbClassOn, true, "Opening iOS keyboard must activate .is-kb-open");
    assert.ok(iosCheck.rootHeightKb <= 462, `Root must shrink above 460px iOS visualViewport, got ${iosCheck.rootHeightKb}px`);
    assert.ok(iosCheck.kbBottom <= 462, `Key Bar must sit flush above 460px iOS keyboard, got bottom=${iosCheck.kbBottom}px`);
    assert.ok(iosCheck.rowsWithKb < iosCheck.rowsBeforeKb - 8, `Owned PTY rows must shrink above keyboard (${iosCheck.rowsWithKb} vs ${iosCheck.rowsBeforeKb})`);
    assert.ok(iosCheck.rowsWithShortcutBar < iosCheck.rowsBeforeKb, `iPad shortcut bar must also shrink PTY rows (${iosCheck.rowsWithShortcutBar} vs ${iosCheck.rowsBeforeKb})`);
    assert.equal(iosCheck.kbClassOff, true, "Dismissing keyboard must remove .is-kb-open");
    assert.ok(iosCheck.rowsAfterDismiss >= iosCheck.rowsBeforeKb - 1, "Dismissing keyboard must restore full terminal rows");
    assert.equal(iosCheck.imeStillFocused, true, "Tapping Key Bar keys must NOT dismiss iOS keyboard / blur IME");
    assert.deepEqual(
      iosCheck.sentBeforeJoyData,
      ["\x1b", "\t", "\x1b[Z", "\x03", "|", "\x0c", "\x01", "\x05", "\x1bb", "\x7f", "\r"],
      `Unexpected Key Bar / sticky modifier / IME sequence: ${JSON.stringify(iosCheck.sentBeforeJoyData)}`,
    );
    assert.equal(iosCheck.ctrlArmed, true, "Single tap on Ctrl must arm one-shot modifier");
    assert.equal(iosCheck.ctrlReleasedAfterOneShot, true, "One-shot Ctrl must release after next char");
    assert.equal(iosCheck.ctrlLocked, true, "Second tap on Ctrl must lock modifier");
    assert.equal(iosCheck.ctrlStillLocked, true, "Locked Ctrl must persist across multiple characters");
    assert.ok(iosCheck.joyEmitted.length >= 2 && iosCheck.joyEmitted.every((s) => s === "\x1b[A"), `Joystick drag UP must emit & repeat ArrowUp, got ${JSON.stringify(iosCheck.joyEmitted)}`);
    assert.equal(iosCheck.leakedAfterRelease, 0, "Joystick must stop repeating immediately on pointerup");

    await exerciseKeyboard(iosPage, kb, focused);
    // Exercise both directions even after the preceding word-buffer tests.
    await iosPage.click('[data-rr-ctl="settings-btn"]');
    await iosPage.click('#rr-stab-keyboard');
    const acCheck = iosPage.locator('input[aria-label="Autocorrect and predictive text"]');
    await acCheck.uncheck();
    assert.equal(await iosPage.locator(".rr-ime-sink").getAttribute("autocorrect"), "off");
    assert.equal(await iosPage.locator(".rr-ime-sink").getAttribute("spellcheck"), "false");
    await acCheck.check();
    const acAttrs = await iosPage.evaluate(() => ({
      autocorrect: window.__rexRuneApp.imeEl.getAttribute("autocorrect"),
      spellcheck: window.__rexRuneApp.imeEl.getAttribute("spellcheck"),
    }));
    assert.equal(acAttrs.autocorrect, "on", "Keyboard Settings toggle must enable autocorrect on IME sink");
    assert.equal(acAttrs.spellcheck, "true", "Keyboard Settings toggle must enable spellcheck on IME sink");
    assert.deepEqual(iosErrors, [], "App errors before axe");
    await assertZeroAxeViolations(iosPage, "Keyboard settings");
    await iosPage.evaluate(() => window.__rexRuneApp.setThemeId("paper-light"));
    await iosPage.evaluate(() => Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {}))));
    await assertZeroAxeViolations(iosPage, "Paper Light keyboard settings");
    await iosPage.keyboard.press("Escape");
    await kb("ctrl").tap();
    const kbAxe = await iosPage.evaluate(async () => {
      const res = await window.axe.run(document.body);
      return res.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => `${v.id}: ${v.help}`);
    });
    assert.deepEqual(kbAxe, [], `axe-core violations with Mobile Key Bar visible: ${kbAxe.join("; ")}`);
    assert.deepEqual(iosErrors, [], `iOS Keyboard E2E errors: ${iosErrors.join("; ")}`);
    const embed = await iosPage.evaluate(async () => {
      const app = window.__rexRuneApp;
      Object.assign(document.body.style, { display: "flex", flexDirection: "column", height: "100dvh" });
      const header = document.createElement("div");
      header.style.flex = "0 0 56px";
      document.body.prepend(header);
      app.container.style.flex = app.rootEl.style.flex = "1 1 auto";
      app.container.style.minHeight = "0";
      const changes = [];
      const vv = visualViewport;
      vv.height = 460;
      vv.dispatchEvent(new Event("resize"));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const rect = app.rootEl.getBoundingClientRect();
      app.onDeactivate();
      const cleared = !app.rootEl.style.position && !app.rootEl.style.maxHeight;
      app.onViewportChange = e => changes.push(e.keyboardOpen);
      app.onActivate();
      app.onDeactivate();
      app.onActivate();
      app.dispose();
      return { top: rect.top, bottom: rect.bottom, cleared, changes };
    });
    assert.deepEqual(embed, { top: 56, bottom: 460, cleared: true, changes: [true, false, true, false] });
    await iosCtx.close();
  });

  console.log(`\nALL ${results.length} E2E SUITES PASSED.`);
} finally {
  await browser.close();
  server.close();
}
