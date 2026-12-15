import assert from "node:assert/strict";
import fs from "node:fs";

export async function releaseWorkflows(browser, port, step, axe) {
  const url = "http://127.0.0.1:" + port + "/web/standalone/index.html";
  const page = await browser.newPage({ viewport: { width: 1080, height: 800 } });
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  page.setDefaultTimeout(12000);
  const press = key => page.keyboard.press(key);
  const settings = async tab => {
    await page.locator('[data-rr-ctl="settings-btn"]').click();
    await page.getByRole("tab", { name: tab, exact: true }).click();
  };
  try {
    await page.goto(url);
    await page.waitForSelector(".rr-pane-canvas");
    await step("Switching a cached tab renders immediately even when the gateway has not answered", async () => {
      await page.evaluate(() => {
        const app = window.__rexRuneApp;
        const rpc = app._rpc.bind(app);
        app._rpc = (request, ...args) => {
          if (request.method !== "session.focus_window") return rpc(request, ...args);
          return new Promise(resolve => { window.acknowledgeFocus = resolve; });
        };
      });
      const tabs = page.locator(".rr-tab .rr-tab-main");
      await tabs.nth(1).click();
      await page.waitForFunction(() => window.acknowledgeFocus && document.querySelector(".rr-tab.active")?.dataset.windowId === "window:workstation-2");
      await page.evaluate(() => window.acknowledgeFocus({}));
      await page.reload();
      await page.waitForSelector(".rr-pane-canvas");
    });
    await step("Late New Tab replies preserve the newer tab and legacy mouse modes allow selection", async () => {
      const result = await page.evaluate(async () => {
        const app = window.__rexRuneApp;
        const rpc = app._rpc.bind(app);
        let respond;
        app._rpc = () => new Promise(resolve => { respond = resolve; });
        const opening = app._newWindow(app.activeSessionId);
        app._rpc = rpc;
        await app._focusWindow(app.activeSessionId, "window:workstation-2");
        respond({ window_id: "window:workstation-1" });
        await opening;
        const pane = app.panes.get(app.focusedBlockId);
        app._handlePtyOutput(pane.blockId, new TextEncoder().encode("\x1b[?1000h"));
        const { x, y } = pane.canvas.getBoundingClientRect();
        pane.canvas.dispatchEvent(new MouseEvent("mousedown", { button: 0, clientX: x + 20, clientY: y + 20, bubbles: true }));
        const selected = pane.selecting;
        window.dispatchEvent(new MouseEvent("mouseup"));
        const deltas = [];
        const scroll = app.wasm.scrollLines;
        app.wasm.scrollLines = (_, lines) => deltas.push(lines);
        for (const dy of [0.25, 0.75, -2]) {
          pane.canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: dy, deltaMode: 1, cancelable: true }));
        }
        app.wasm.scrollLines = scroll;
        return [app.activeWindowId, selected, deltas];
      });
      assert.deepEqual(result, ["window:workstation-2", true, [1, -2]]);
      await page.reload();
      await page.waitForSelector(".rr-pane-canvas");
    });
    await step("Late zoom respects the sidebar and rejected pastes cannot submit a partial command", async () => {
      await page.evaluate(() => {
        const app = window.__rexRuneApp;
        window.sent = [];
        app.transport.sendInput = (_, text) => { window.sent.push(text); return true; };
        const rpc = app._rpc.bind(app);
        app._rpc = (req, ...args) => {
          if (req.method === "session.zoom_block") return new Promise(resolve => { window.finishZoom = resolve; });
          if (req.method === "block.event" && req.payload.event?.type === "paste") {
            return new Promise((resolve, reject) => { window.answerPaste = ok => ok ? resolve({}) : reject(Error("refused")); });
          }
          return rpc(req, ...args);
        };
        window.zoom = app._zoomBlock(app.focusedBlockId);
        app.sidebarFilterInput.focus();
      });
      await page.keyboard.type("pro");
      await page.evaluate(async () => { window.finishZoom({}); await window.zoom; });
      await page.keyboard.type("d");
      await press("Enter");
      assert.equal(await page.evaluate(() => window.__rexRuneApp.sidebarFilterInput.value), "prod");
      assert.deepEqual(await page.evaluate(() => window.sent), []);
      await page.locator(".rr-pane-canvas").first().click();
      for (const ok of [false, true]) {
        await page.evaluate(() => {
          const s = window.__rexRuneApp;
          s._pasteIntoBlock(s.focusedBlockId, "example");
        });
        await page.keyboard.type("suffix");
        await press("Enter");
        assert.deepEqual(await page.evaluate(() => window.sent), []);
        await page.evaluate(ok => window.answerPaste(ok), ok);
        if (!ok) {
          await page.getByRole("button", { name: "Review terminal" }).click();
          assert.deepEqual(await page.evaluate(() => window.sent), []);
        } else {
          assert.equal(await page.evaluate(() => window.sent.join("")), "suffix\r");
        }
      }
      await page.reload();
      await page.waitForSelector(".rr-pane-canvas");
    });
    await step("Paste shortcuts keep Enter behind both the clipboard read and the gateway", async () => {
      await page.locator(".rr-pane-canvas").first().click();
      await page.evaluate(() => {
        const app = window.__rexRuneApp;
        window.inputLog = [];
        app.transport.sendInput = (id, text) => { window.inputLog.push(text); return true; };
        const rpc = app._rpc.bind(app);
        app._rpc = (req, ...args) => {
          if (req.method !== "block.event" || req.payload.event?.type !== "paste") return rpc(req, ...args);
          window.inputLog.push("paste");
          return new Promise(resolve => { window.confirmPaste = resolve; });
        };
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
          readText: () => new Promise((resolve, reject) => { window.clip = { resolve, reject }; }),
        } });
      });
      const log = () => page.evaluate(() => window.inputLog);
      await press("Control+Shift+v");
      await press("Enter");
      assert.deepEqual(await log(), []);
      await page.evaluate(() => window.clip.resolve("example"));
      assert.deepEqual(await log(), ["paste"]);
      await page.evaluate(() => window.confirmPaste({}));
      assert.deepEqual(await log(), ["paste", "\r"]);

      for (const outcome of ["denied", "empty", "multiline"]) {
        await press("Control+Shift+v");
        await press("Enter");
        await page.evaluate(result => {
          if (result === "denied") window.clip.reject(Error("denied"));
          else window.clip.resolve(result === "empty" ? "" : "one\ntwo");
        }, outcome);
        await page.getByRole("button", { name: "Review terminal" }).click();
        assert.deepEqual(await log(), ["paste", "\r"]);
      }

      // Denying access with no suffix still allows manual entry.
      await press("Control+Shift+v");
      await page.evaluate(() => window.clip.reject(Error("denied")));
      await page.getByLabel("Text to paste").fill("example");
      await page.getByRole("button", { name: "Paste", exact: true }).click();
      assert.deepEqual(await log(), ["paste", "\r", "paste"]);
      await page.evaluate(() => window.confirmPaste({}));

      // A second pane cannot submit a command missing its paste.
      await press("Control+Shift+v");
      await page.evaluate(() => window.clip.resolve("first"));
      await page.evaluate(() => window.__rexRuneApp._splitPane("right"));
      await page.locator(".rr-pane-canvas").last().click();
      await press("Control+Shift+v");
      await press("Enter");
      await page.getByRole("button", { name: "Review terminal" }).click();
      await page.evaluate(() => window.confirmPaste({}));
      assert.deepEqual(await log(), ["paste", "\r", "paste", "paste"]);
      await page.reload();
      await page.waitForSelector(".rr-pane-canvas");
    });
    await step("Delayed pane replies leave Activity navigation and Enter in the sidebar", async () => {
      await page.locator(".rr-pane-canvas").first().click();
      await page.evaluate(() => {
        const app = window.__rexRuneApp;
        window.inputLog = [];
        app.transport.sendInput = (id, text) => { window.inputLog.push(text); return true; };
        const rpc = app._rpc.bind(app);
        app._rpc = (req, ...args) => req.method === "session.zoom_block"
          ? new Promise(resolve => { window.doneZoom = resolve; }) : rpc(req, ...args);
        window.zoom = app._zoomBlock(app.focusedBlockId);
      });
      await press("Control+Shift+a");
      const row = () => page.evaluate(() => document.activeElement.dataset.windowId);
      const id = await row();
      assert.ok(id);
      await page.evaluate(async () => { window.doneZoom({}); await window.zoom; });
      assert.equal(await row(), id);
      await press("ArrowUp");
      const next = await row();
      assert.ok(next && next !== id);
      await press("Enter");
      assert.equal(await page.evaluate(() => window.__rexRuneApp.activeWindowId), next);
      assert.deepEqual(await page.evaluate(() => window.inputLog), []);
      await page.reload();
      await page.waitForSelector(".rr-pane-canvas");
    });
    await step("Redrawing a toolbar or sidebar never sends control activation to the terminal", async () => {
      for (const selector of [".rr-seg-btn", "[data-rr-ctl=new-session]", "[data-rr-ctl=settings-btn]", ".rr-sess-row"]) {
        await page.locator(".rr-pane-canvas").first().click();
        if (selector === ".rr-sess-row") await page.getByRole("tab", { name: "By session" }).click();
        await page.evaluate(() => {
          const app = window.__rexRuneApp;
          window.inputLog = [];
          app.transport.sendInput = (id, text) => { window.inputLog.push(text); return true; };
          const rpc = app._rpc.bind(app);
          app._rpc = (req, ...args) => req.method === "session.zoom_block"
            ? new Promise(resolve => { window.doneZoom = resolve; }) : rpc(req, ...args);
          window.zoom = app._zoomBlock(app.focusedBlockId);
        });
        const button = page.locator(selector).first();
        await button.focus();
        await page.evaluate(async () => { window.doneZoom({}); await window.zoom; });
        assert.equal(await button.evaluate(el => el === document.activeElement), true, selector);
        await press("Enter");
        assert.deepEqual(await page.evaluate(() => window.inputLog), []);
        await page.reload();
        await page.waitForSelector(".rr-pane-canvas");
      }
    });
    await step("Dropping a pending paste on disconnect or navigation gives a warning and never forwards the suffix", async () => {
      for (const disconnect of [true, false]) {
        await page.locator(".rr-pane-canvas").first().click();
        await page.evaluate(() => {
          const app = window.__rexRuneApp;
          window.inputLog = [];
          app.transport.sendInput = (id, text) => { window.inputLog.push(text); return true; };
          const rpc = app._rpc.bind(app);
          app._rpc = (req, ...args) => req.method === "block.event" && req.payload.event?.type === "paste"
            ? new Promise(resolve => { window.donePaste = resolve; }) : rpc(req, ...args);
          Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: async () => "test" } });
        });
        await press("Control+Shift+v");
        await page.waitForFunction(() => !!window.donePaste);
        await page.keyboard.type("tail");
        await press("Enter");
        if (disconnect) await page.evaluate(() => window.__rexRuneApp.transport.handlers.onState("disconnected"));
        else await page.locator(".rr-tab .rr-tab-main").nth(1).click();
        await page.evaluate(() => window.donePaste({}));
        await page.locator(".rr-toast", { hasText: "Input discarded" }).first().waitFor();
        assert.deepEqual(await page.evaluate(() => window.inputLog), []);
        await page.reload();
        await page.waitForSelector(".rr-pane-canvas");
      }
    });
    await step("Reparenting panes preserves Find and header buttons and stream errors report interrupted input", async () => {
      await page.locator(".rr-pane-canvas").first().click();
      await page.evaluate(() => {
        window.inputLog = [];
        window.__rexRuneApp.transport.sendInput = (id, text) => { window.inputLog.push(text); return true; };
      });
      for (const find of [true, false]) {
        if (find) await press("Control+Shift+f");
        else await page.evaluate(() => window.__rexRuneApp._splitPane("right"));
        const button = page.locator(find ? '[aria-label="Next match"]' : '.rr-pane-header [aria-label="Split right"]').first();
        await button.focus();
        assert.ok(await button.evaluate(el => document.activeElement === el));
        await page.evaluate(() => {
          const app = window.__rexRuneApp;
          for (const pane of app.panes.values()) pane._headerSig = "";
          app._renderAll();
        });
        assert.ok(await button.evaluate(el => document.activeElement === el));
        await press("Enter");
        assert.deepEqual(await page.evaluate(() => window.inputLog), []);
        if (find) await press("Escape");
      }
      await page.evaluate(() => {
        const app = window.__rexRuneApp;
        const id = app.focusedBlockId;
        app.reauthBufferable.add(id);
        app._bufferReauthInput(id, "example");
        app.transport.handlers.onBlockLifecycle({ type: "block.stream_error", block_id: id, sub_gen: app.subGens.get(id) || 1 });
      });
      await page.locator(".rr-toast", { hasText: "Buffered keystrokes" }).first().waitFor();
      assert.deepEqual(await page.evaluate(() => window.inputLog), []);
      await page.reload();
      await page.waitForSelector(".rr-pane-canvas");
    });
    await step("Canvas2D cached redraw agrees after clearing the glyph cache across wide text, color and cursor changes", async () => {
      const changed = await page.evaluate(async () => {
        const { Canvas2DTerminalRenderer } = await import("/dist/renderer-canvas2d.js");
        const { wasm } = window.__rexRuneApp;
        const handle = wasm.createTerminal(90, 8, 50);
        const canvas = document.createElement("canvas");
        const renderer = new Canvas2DTerminalRenderer(canvas);
        renderer.resizeCanvas(860, 180, 90, 8);
        const pixels = r => r.ctx.getImageData(0, 0, r.canvas.width, r.canvas.height).data;
        const diffs = [];
        try {
          for (const input of ["\x1b[2J\x1b[H" + "状態 abc ".repeat(9), "\x1b[1;24H\x1b[31m変化",
            "\x1b[1;42H\x1b[7m１２", "\x1b[0m\x1b[2;1H" + "ABCDEFGHIJ".repeat(8),
            "\x1b[2;35H*\x1b[2;37H", "\x1b[1;1H" + "状態変化".repeat(10), "\x1b[1;24H\x1b[31m言語",
            "\x1b[2;40H\x1b[1K", "\x1b[?25l"]) {
            wasm.feed(handle, new TextEncoder().encode(input));
            renderer.render(wasm, handle, { force: true });
            const cached = pixels(renderer);
            renderer._atlas = null;
            renderer.invalidate();
            renderer.render(wasm, handle, { force: true });
            const fresh = pixels(renderer);
            let diff = 0;
            for (let i = 0; i < fresh.length; i++) if (Math.abs(cached[i] - fresh[i]) > 2) diff++;
            diffs.push(diff);
          }
        } finally {
          renderer.dispose();
          wasm.freeTerminal(handle);
        }
        return diffs;
      });
      assert.deepEqual(changed, Array(9).fill(0));
    });
    await step("Idle rendering sleeps and coalesces output into one frame", async () => {
      await page.waitForFunction(() => window.__rexRuneApp.slots.frameRequest == null);
      const result = await page.evaluate(async () => {
        const slot = window.__rexRuneApp;
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        await frame();
        const idle = slot.slots.frameRequest == null;
        const write = () => slot._handlePtyOutput(slot.focusedBlockId, new TextEncoder().encode("test"));
        write();
        const first = slot.slots.frameRequest;
        write();
        const shared = first != null && first === slot.slots.frameRequest;
        await frame();
        return [idle, shared, slot.panes.get(slot.focusedBlockId).dirty];
      });
      assert.deepEqual(result, [true, true, false]);
    });
    await step("Live font weights and fallbacks, forced blinking and reduced motion", async () => {
      await page.locator('[data-rr-ctl="split-right"]').click();
      await page.locator(".rr-pane-canvas").nth(1).waitFor();
      await settings("Terminal");
      await page.getByLabel("Font weight", { exact: true }).selectOption("500");
      await page.getByLabel("Bold weight", { exact: true }).selectOption("900");
      await page.getByRole("checkbox", { name: "Italic", exact: true }).check();
      await page.getByLabel("Fallback fonts").fill("Test Mono, Noto Sans");
      await press("Tab");
      await page.getByLabel("Blink speed").selectOption("custom");
      await page.getByLabel("Blink duration").fill("400");
      await press("Tab");
      await page.getByRole("checkbox", { name: "Force style" }).check();
      await page.waitForFunction(() => getComputedStyle(document.querySelector(".rr-cursor-preview")).visibility === "hidden");
      const blink = await page.evaluate(async () => {
        const slot = window.__rexRuneApp;
        const pane = slot.panes.get(slot.focusedBlockId);
        // A resize or font change may still require one paint. Flush that
        // work before measuring the next 100 cursor-only transitions.
        slot.renderFrame();
        const phase = slot.cursorClock.start + 100;
        slot.renderFrame(phase);
        const draw = pane.renderer.render.bind(pane.renderer);
        let repaints = 0;
        pane.renderer.render = (...args) => { repaints++; return draw(...args); };
        const start = performance.now();
        const observer = new MutationObserver(() => {});
        observer.observe(pane.cursorEl, { attributes: true, attributeFilter: ["hidden"] });
        for (let i = 1; i <= 100; i++) slot.renderFrame(phase + i * 200);
        const flips = observer.takeRecords().length;
        observer.disconnect();
        pane.renderer.render = draw;
        return { repaints, flips, ms: performance.now() - start };
      });
      console.log("100 cursor half-cycles", blink);
      assert.equal(blink.flips, 100);
      assert.equal(blink.repaints, 0);
      // Even a no-echo input must wake the cursor before the next blink.
      const visible = await page.evaluate(() => {
        const app = window.__rexRuneApp;
        const pane = app.panes.get(app.focusedBlockId);
        const send = app.transport.sendInput;
        try {
          app.transport.sendInput = () => true;
          app.renderFrame(app.cursorClock.start + 300);
          if (!pane.cursorEl.hidden) return false;
          const before = performance.now();
          const requestFrame = app.slots.requestFrame;
          let scheduled = false;
          app.slots.requestFrame = () => { scheduled = true; requestFrame.call(app.slots); };
          try { app._sendPtyInput(pane.blockId, "x"); }
          finally { app.slots.requestFrame = requestFrame; }
          if (!scheduled) return false;
          // Check the frame immediately following the reset without letting
          // a busy runner jump over the entire 200 ms visible half-cycle.
          app.renderFrame(app.cursorClock.start + 1);
          return app.cursorClock.start >= before && !pane.cursorEl.hidden;
        } finally { app.transport.sendInput = send; }
      });
      assert.equal(visible, true);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.waitForFunction(() => getComputedStyle(document.querySelector(".rr-cursor-preview")).visibility === "visible");
      const fonts = await page.evaluate(() => [...window.__rexRuneApp.panes.values()].filter(p => p.mounted).map(p =>
        [p.renderer.weight, p.renderer.bold, p.renderer.italic, p.renderer.fontFamily.includes('"Test Mono", "Noto Sans"')]));
      assert.deepEqual(fonts, [[500, 900, true, true], [500, 900, true, true]]);
      await axe(page, "Terminal appearance");
      await press("Escape");
    });
    await step("Move tab appends without switching sessions, preserves blocks, and stops at either end", async () => {
      const state = () => page.evaluate(() => {
        const s = window.__rexRuneApp;
        return [s.activeSessionId, s.activeWindowId, s.transport._sessions().map(v => v.windows.map(w => w.window_id))];
      });
      const before = await state();
      const move = async direction => {
        await page.locator('[data-rr-ctl="palette-btn"]').click();
        await page.locator(".rr-palette-input").fill("Move tab to " + direction + " session");
        await press("Enter");
      };
      await move("previous");
      assert.deepEqual(await state(), before);
      await move("next");
      await page.waitForFunction(() => window.__rexRuneApp.activeWindowId === "window:workstation-2");
      assert.deepEqual(await state(), [before[0], "window:workstation-2",
        [["window:workstation-2"], ["window:workstation-3", before[1]]]]);
      const dst = await page.evaluate(() => window.__rexRuneApp.transport._sessions()[1]);
      assert.equal(dst.active_window_id, "window:workstation-3");
      assert.equal(dst.windows[1].layers[0].blocks.length, 2);
    });
    await step("Undo Close Off omits both fields and never offers an undo", async () => {
      await settings("Interface");
      await page.getByLabel("Undo Close time limit").selectOption("0");
      await page.getByLabel("Rounded window corners").check();
      await press("Escape");
      await page.locator(".rr-tab.active").click({ button: "right" });
      await page.locator('[data-ctx-action="tab.close"]').click();
      await page.getByRole("button", { name: "Close tab", exact: true }).last().click();
      await page.waitForFunction(() => window.__rexRuneApp.transport._sessions()[0].windows.length === 0);
      assert.deepEqual(await page.evaluate(() => [window.__rexRuneApp.undoAvailable, window.__rexRuneApp.transport.undoStack.length]), [false, 0]);
    });
    await page.evaluate(async () => {
      const s = window.__rexRuneApp;
      const { parseConfig } = await import("/web/src/ui/config.js");
      s.options.configTargets = [s.selectedTargetId];
      s.config.value = parseConfig({ bindings: [{ keys: ["ctrl+g"], action: "client.tab.new" }] });
    });
    await page.keyboard.down("Control");
    await page.keyboard.down("g");
    await page.keyboard.down("g");
    await page.keyboard.up("g");
    await page.keyboard.up("Control");
    await page.waitForFunction(() => window.__rexRuneApp.transport._sessions()[0].windows.length === 1);
    await page.evaluate(() => {
      const s = window.__rexRuneApp;
      s.config.reset();
      delete s.options.configTargets;
    });
    await page.keyboard.down("Control");
    await page.keyboard.down("Alt");
    await page.keyboard.down("t");
    await page.keyboard.down("t");
    await page.keyboard.up("t");
    await page.keyboard.up("Alt");
    await page.keyboard.up("Control");
    await page.waitForFunction(() => window.__rexRuneApp.transport._sessions()[0].windows.length === 2);
    await revisions(page, step);
    await step("Active workspace detects a verified update without opening Settings", async () => {
      const manifest = JSON.parse(fs.readFileSync(new URL("../../dist/manifest.json", import.meta.url)));
      let checks = 0;
      await page.route("**/dist/manifest.json", route => {
        checks++;
        return route.fulfill({ json: { ...manifest, version: "1.0.0" } });
      });
      await page.clock.install();
      await page.reload();
      await page.waitForSelector(".rr-pane-canvas");
      await page.clock.fastForward(59000);
      await press("a");
      await page.clock.fastForward(1100);
      await page.getByText(/Web client 1.0.0 is available/).waitFor();
      await settings("Updates");
      await page.getByRole("button", { name: "Reload to finish" }).waitFor();
      assert.equal(checks, 1);
      await page.keyboard.press("Escape");
      await page.clock.fastForward(57500);
      await press("a");
      await page.clock.fastForward(3500);
      // A second manifest request would also download every file on this page.
      await page.waitForTimeout(100);
      assert.equal(checks, 1, "Stop background downloads once an upgrade has been verified");
      await page.locator('[data-rr-ctl="settings-btn"] .rr-dot').waitFor();
    });
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

// WELCOME selects the revision. Deliberately advertise a newer ceiling in
// server.version to catch clients that promote a live connection.
async function revisions(page, step) {
  const mount = async (revision, process = "missing") => {
    await page.evaluate(async ({ revision, process }) => {
      window.__rexRuneApp.dispose();
      localStorage.removeItem("rex-rune-web.settings.v1");
      const { mountRexRuneClient, MockRexTransport } = await import("/dist/rex-rune-client.js");
      class RevisionTransport extends MockRexTransport {
        setHandlers(handlers) {
          super.setHandlers({ ...handlers, onReady: info => handlers.onReady({ ...info, api_revision: revision }) });
        }
        async rpc(method, payload) {
          if (method === "server.version") return { api_revision: 42 };
          if (method === "session.close_window" || method === "session.transfer_window") window.requests.push(payload);
          if (method === "block.method") {
            if (payload.method === "program_status") return { records: [] };
            if (payload.method === "process") {
              const shell = { name: "bash", pid: 94 };
              if (process === "missing") throw new Error("no process rights");
              return { foreground: shell, child: process === "idle" ? shell : undefined };
            }
            if (payload.method === "program_resume_records") return {
              records: ["program_not_found", "program_in_dir"].map(untrusted_reason =>
                ({ command: ["example"], untrusted_reason, trusted: false })),
            };
          }
          return super.rpc(method, payload);
        }
      }
      window.requests = [];
      window.__rexRuneApp = mountRexRuneClient(document.getElementById("app"), {
        transport: new RevisionTransport(), wasmUrl: "/dist/rex_rune_wasm.wasm",
        initialSettings: { renderer: "canvas2d", sidebarOpen: true, sidebarTab: "sessions", undoSeconds: 120, confirmIfRunning: true },
      });
    }, { revision, process });
    await page.waitForSelector(".rr-pane-canvas");
    assert.equal(await page.evaluate(() => window.__rexRuneApp.serverInfo.apiRevision), Math.min(41, revision));
  };
  await step("Negotiated API 31, 33 and 41 use exact close fields, prompt on incomplete data, and hold idle shells", async () => {
    for (const [revision, process, fields] of [
      [31, "missing", { undoable: true }],
      [33, "partial", { undoable_for_secs: 120 }],
      [41, "missing", { undoable_for_secs: 120 }],
      [41, "idle", { undoable_for_secs: 600 }],
    ]) {
      await mount(revision, process);
      await page.locator(".rr-tab.active").click({ button: "right" });
      await page.locator('[data-ctx-action="tab.close"]').click();
      if (process !== "idle") {
        await page.getByRole("button", { name: "Keep running" }).waitFor();
        assert.deepEqual(await page.evaluate(() => window.requests), []);
        await page.getByRole("button", { name: "Close tab", exact: true }).last().click();
      }
      await page.waitForFunction(() => window.requests.length > 0);
      assert.deepEqual(await page.evaluate(() => window.requests),
        [{ session_id: "session:workstation-1", window_id: "window:workstation-1", ...fields }]);
    }
  });
  await step("Unsupported transfer explains API 22 and newer servers show both program resume reasons", async () => {
    await mount(21);
    await page.keyboard.press("Control+Shift+p");
    await page.locator(".rr-palette-input").fill("Move tab to next session");
    assert.ok(await page.locator(".rr-palette-row").first().isDisabled());
    await page.getByText("Requires Rex API 22 or later").first().waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".rr-tab .rr-tab-main").first().click({ button: "right" });
    await page.locator(".rr-ctx-heading").filter({ hasText: "Requires Rex API 22 or later" }).waitFor();
    assert.ok(await page.locator('[data-ctx-action^="tab.transfer."]').first().isDisabled());
    await page.keyboard.press("Escape");
    const destination = page.locator(".rr-sess-row:not(.active)").first();
    assert.match(await destination.getAttribute("title"), /Requires Rex API 22/);
    assert.equal(await destination.evaluate(row => {
      const dataTransfer = new DataTransfer();
      const drag = type => new DragEvent(type, { cancelable: true, bubbles: true, dataTransfer });
      const tab = document.querySelector(".rr-tab");
      tab.dispatchEvent(drag("dragstart"));
      const accepted = !row.dispatchEvent(drag("dragover"));
      tab.dispatchEvent(drag("dragend"));
      return accepted;
    }), false);
    assert.deepEqual(await page.evaluate(() => window.requests), []);
    await mount(42);
    await page.keyboard.press("Control+Shift+p");
    await page.locator(".rr-palette-input").fill("Program Resume History");
    await page.keyboard.press("Enter");
    await page.getByText(/Rex could not find the program/).waitFor();
    await page.getByText(/Rex found only a different file/).waitFor();
    await page.keyboard.press("Escape");
  });
}
