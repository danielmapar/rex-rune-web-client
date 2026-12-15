import assert from "node:assert/strict";
import fs from "node:fs";

export async function exerciseWorkspace(browser, port, runStep, checkAxe) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 840 } });
  const errors = [];
  let wasmRequests = 0;
  page.on("request", request => { if (request.url().endsWith(".wasm")) wasmRequests++; });
  page.on("pageerror", err => errors.push(err.message));
  page.setDefaultTimeout(15000);
  const root = page.locator(".rr-root").first();
  const menu = async (slot = root) => slot.getByRole("button", { name: "Workspace actions" }).click();
  const action = id => page.locator('[data-ctx-action="' + id + '"]');
  const open = () => page.goto("http://127.0.0.1:" + port + "/web/standalone/index.html");
  const keys = key => page.keyboard.press(key);

  await page.addInitScript(() => {
    localStorage.setItem("rex-rune-web.settings.v1", JSON.stringify({ renderer: "canvas2d" }));
  });
  try {
    await open();
    await page.waitForSelector(".rr-pane-canvas");
    await runStep("Activity follows the keyboard selection through regroup and live status changes", async () => {
      await page.locator(".rr-side-tab").first().focus();
      await keys("ArrowDown");
      await keys("ArrowRight");
      assert.equal(await page.locator(".rr-state-row:focus .rr-state-name").textContent(), "builds");
      await page.evaluate(() => window.__rexRuneApp.activity.recordOsc7501("block:workstation-2", { state: "error" }));
      await page.getByText("Error", { exact: true }).first().waitFor();
      await page.getByRole("tab", { name: "By session" }).click();
      assert.equal(await page.locator(".rr-side-tab:focus").textContent(), "builds");
      await keys("Enter");
      await page.locator(".rr-tab.active").filter({ hasText: "builds" }).waitFor();
    });

    await runStep("Equal split survives server refresh, Zoomed restores and Reveal shows pane controls", async () => {
      await page.click('[data-rr-ctl="split-right"]');
      const divider = page.locator(".rr-divider");
      const box = await divider.boundingBox();
      await page.mouse.move(box.x + 2, box.y + 20);
      await page.mouse.down();
      await page.mouse.move(box.x + 102, box.y + 20, { steps: 5 });
      await page.mouse.up();
      assert.ok(await page.locator(".rr-split-child").first().evaluate(n => +n.style.flexGrow > 0.55));
      await divider.dblclick();
      await page.waitForFunction(() => {
        const app = window.__rexRuneApp;
        return app.transport._sessions()[0].windows[1].layers[0].layout.split.ratio === 0.5;
      });
      assert.deepEqual(await page.locator(".rr-split-child").evaluateAll(nodes => nodes.map(n => +n.style.flexGrow)), [0.5, 0.5]);
      await page.locator(".rr-pane.focused [aria-label='Zoom pane']").click();
      await page.getByRole("button", { name: "Zoomed", exact: true }).click();
      await divider.waitFor();
      await menu();
      await action("slot.reveal").click();
      assert.equal(await page.locator(".rr-pane:not(.focused) .rr-icon-btn").first().evaluate(n => getComputedStyle(n).opacity), "1");
    });

    await runStep("Blur dismisses only menus and suppresses focus and clipboard writes", async () => {
      await page.locator(".rr-tab.active").click({ button: "right" });
      await page.getByRole("menu").waitFor();
      const blurred = await page.evaluate(() => {
        const app = window.__rexRuneApp;
        const writes = [];
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async text => writes.push(text) } });
        window.dispatchEvent(new Event("blur"));
        const { handle } = app.panes.get(app.focusedBlockId);
        app.wasm.feed(handle, new TextEncoder().encode("\x1b[Hcopy me"));
        app.wasm.setSelection(handle, 0, 0, 0, 6);
        window.writes = writes;
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "C", ctrlKey: true, shiftKey: true }));
        return [app.ctxMenu.isOpen(), app.rootEl.classList.contains("has-focus"), writes.length];
      });
      assert.deepEqual(blurred, [false, false, 0]);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForFunction(() => document.activeElement === window.__rexRuneApp.imeEl);
      await keys("Control+Shift+c");
      assert.deepEqual(await page.evaluate(() => window.writes), ["copy me"]);
      await keys("Control+k");
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      await page.locator(".rr-palette-dialog").waitFor();
      await keys("ArrowDown");
      await keys("ArrowDown");
      await page.locator(".rr-palette-input").fill("s");
      assert.equal(await page.locator(".rr-palette-row").first().getAttribute("aria-selected"), "true");
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await keys("Escape");
    });

    await runStep("Keyboard choice stays visible on resize and returns the selected ID once", async () => {
      await page.evaluate(() => {
        const choices = Array.from({ length: 32 }, (_, i) => ({ id: i, label: "Item " + i }));
        window.chosen = window.__rexRuneApp.choose("Choose one", choices);
      });
      for (let i = 0; i < 12; i++) await keys("ArrowDown");
      await page.setViewportSize({ width: 640, height: 480 });
      await page.waitForFunction(() => {
        const item = document.querySelector(".rr-palette-row.active").getBoundingClientRect();
        const list = document.querySelector(".rr-palette-list").getBoundingClientRect();
        return item.top >= list.top - 1 && item.bottom <= list.bottom + 1;
      });
      await keys("Enter");
      assert.equal(await page.evaluate(() => window.chosen), 12);
    });

    await runStep("Narrow toolbar shows pending Vim keys and reveals the active tab on title and status changes", async () => {
      await page.click('[data-rr-ctl="sidebar-toggle"]');
      await page.setViewportSize({ width: 390, height: 740 });
      await page.locator(".rr-pane.focused canvas").click();
      await keys("Control+Shift+x");
      await keys("2");
      await keys("y");
      assert.equal(await page.locator(".rr-copy-status").textContent(), "COPY 2y");
      await keys("Escape");
      await keys("v");
      assert.equal(await page.locator(".rr-copy-status").textContent(), "VISUAL");
      await keys("Escape");
      await keys("Escape");
      await page.evaluate(() => {
        const app = window.__rexRuneApp;
        app._activeView().windows[0].label = "a very long title changed by another client";
        app.activity.recordOsc7501("block:workstation-1", { state: "waiting" });
      });
      await page.getByText("Needs you", { exact: true }).first().waitFor();
      await page.waitForFunction(() => {
        const rail = document.querySelector(".rr-tabs").getBoundingClientRect();
        const active = document.querySelector(".rr-tab.active").getBoundingClientRect();
        return active.left >= rail.left - 1 && active.right <= rail.right + 1;
      });
    });

    await runStep("Settings search, local font choice, resize, deployment update and reload", async () => {
      await page.setViewportSize({ width: 640, height: 480 });
      await page.route("**/dist/manifest.json", route => route.fulfill({ json: {
        ...JSON.parse(fs.readFileSync(new URL("../../dist/manifest.json", import.meta.url))), version: "0.10.0",
      }}));
      await page.evaluate(() => {
        window.fontQueries = 0;
        window.queryLocalFonts = async () => {
          window.fontQueries++;
          if (window.fontQueries === 1) throw new DOMException("Denied", "NotAllowedError");
          return [{ family: "Fixture Mono" }, { family: "Fixture Mono" }];
        };
      });
      await page.click('[data-rr-ctl="settings-btn"]');
      const search = page.getByRole("searchbox", { name: "Find a setting" });
      await search.fill("font family");
      await search.press("Enter");
      const picker = page.getByLabel("Terminal font family");
      assert.equal(await page.evaluate(() => window.fontQueries), 0);
      await page.getByRole("button", { name: "Show installed fonts" }).click();
      await page.getByRole("status").filter({ hasText: /permission in site settings/ }).waitFor();
      await page.getByRole("button", { name: "Retry installed fonts" }).click();
      await picker.selectOption({ label: "Fixture Mono" });
      assert.equal(await picker.locator("option", { hasText: "Fixture Mono" }).count(), 1);
      assert.equal(await picker.inputValue(), '"Fixture Mono", monospace');
      await page.getByRole("tab", { name: "Terminal", exact: true }).click();
      await page.getByRole("button", { name: "Show installed fonts" }).click();
      assert.equal(await picker.locator("option:checked").textContent(), "Fixture Mono");
      assert.equal(await picker.locator("option", { hasText: "Fixture Mono" }).count(), 1);
      await page.evaluate(() => { window.queryLocalFonts = undefined; });
      await page.getByRole("tab", { name: "Terminal", exact: true }).click();
      assert.equal(await page.getByRole("button", { name: "Show installed fonts" }).count(), 0);
      await picker.selectOption({ label: "DejaVu Sans Mono" });
      await page.setViewportSize({ width: 390, height: 600 });
      assert.equal(await picker.inputValue(), "DejaVu Sans Mono, monospace");
      assert.equal(await page.evaluate(() => window.__rexRuneApp.panes.get(window.__rexRuneApp.focusedBlockId).renderer.fontFamily),
        "DejaVu Sans Mono, monospace");
      await page.route("**/dist/manifest.json", route => route.fulfill({ json: {
        package: "rex-rune-web-client", version: "0.10.0",
        files: { "rex-rune-client.js": { sha256: "a".repeat(64) }, "new.js": {} },
      }}), { times: 1 });
      const updates = page.getByRole("tab", { name: "Updates" });
      await updates.click();
      await page.getByText(/Reload this page manually/).waitFor();
      assert.equal(await page.getByRole("button", { name: "Reload to finish" }).count(), 0);
      await updates.click();
      await page.getByText("Version 0.10.0 is available.").waitFor();
      await Promise.all([page.waitForEvent("load"), page.getByRole("button", { name: "Reload to finish" }).click()]);
      await page.setViewportSize({ width: 1440, height: 840 });
      await page.waitForSelector(".rr-pane-canvas");
    });

    await runStep("Independent slots, pins, swap, input isolation, close slot without closing panes", async () => {
      await page.locator(".rr-tab").last().click({ button: "right" });
      await action("tab.pin").click();
      const before = wasmRequests;
      await menu();
      await action("slot.add").filter({ hasText: "Builder" }).click();
      const builder = page.locator(".rr-slot").filter({ has: page.locator('[data-block-id="block:builder-01-1"]') });
      await builder.locator(".rr-pane-canvas").waitFor();
      assert.equal(await page.locator(".rr-slot .rr-tabs").count(), 2);
      assert.equal(wasmRequests, before, "Slot reuses the compiled module");
      await page.evaluate(() => {
        const slot = window.__rexRuneApp.slots.selected;
        const wins = slot._activeView().windows;
        for (let i = 0; i < 8; i++) wins.push({ ...wins[1], window_id: "synthetic-" + i, label: "Long terminal title " + i });
        slot.activeWindowId = wins.at(-1).window_id;
        slot._renderToolbar();
      });
      await page.waitForFunction(() => {
        const slot = window.__rexRuneApp.slots.selected;
        const strip = slot.toolbarEl.querySelector(".rr-tabs");
        const active = strip.querySelector(".rr-tab.active").getBoundingClientRect();
        const rail = strip.getBoundingClientRect();
        return strip.scrollLeft > 0 && active.left >= rail.left - 1 && active.right <= rail.right + 1;
      });
      await page.evaluate(() => {
        const slot = window.__rexRuneApp.slots.selected;
        const wins = slot._activeView().windows;
        wins.splice(2);
        slot.activeWindowId = wins[0].window_id;
        slot._renderToolbar();
      });
      const persisted = await page.evaluate(() => {
        const [a, b] = window.__rexRuneApp.slots.items;
        a._updateSettings({ showWorkingWord: true });
        a.activity.toggleMute("same-window-id");
        b._updateSettings({ sidebarOpen: false });
        const stored = JSON.parse(localStorage.getItem("rex-rune-web.settings.v1"));
        return [a.wasm.memory !== b.wasm.memory, b.settings.showWorkingWord, stored.showWorkingWord,
          stored.mutedByTarget.workstation, b.activity.isMuted("same-window-id")];
      });
      assert.deepEqual(persisted, [true, true, true, ["same-window-id"], false]);
      await page.locator(".rr-pin").focus();
      await page.evaluate(() => window.__rexRuneApp._renderToolbar());
      assert.equal(await page.locator(".rr-pin:focus").count(), 1);
      if (browser.browserType().name() === "chromium") await checkAxe(page, "Multi-server workspace");
      await page.evaluate(() => {
        const app = window.__rexRuneApp;
        window.sent = [];
        window.closes = [];
        window.pastes = [];
        for (const slot of app.slots.items) {
          slot.transport.sendInput = (id, data) => { window.sent.push([id, data]); return true; };
          const rpc = slot.transport.rpc.bind(slot.transport);
          slot.transport.rpc = (method, payload) => {
            if (method === "block.event" && payload.event?.type === "paste") window.pastes.push(payload.block_id);
            if (/close|destroy/.test(method)) window.closes.push(method);
            return rpc(method, payload);
          };
        }
      });
      await builder.locator("canvas").click();
      await keys("a");
      await page.evaluate(() => {
        const slot = window.__rexRuneApp.slots.selected;
        navigator.clipboard.readText = () => new Promise(resolve => { window.finishPaste = resolve; });
        window.paste = slot._pasteFromClipboard();
      });
      await root.locator("canvas").click();
      await builder.locator("canvas").click();
      await page.evaluate(async () => { window.finishPaste("late"); await window.paste; });
      assert.deepEqual(await page.evaluate(() => window.pastes), []);
      // Returning to the same pane cannot make an old clipboard read safe.
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Review terminal" }).click();
      assert.deepEqual(await page.evaluate(() => window.sent), [["block:builder-01-1", "a"]]);
      await menu(builder);
      await action("slot.swap").click();
      await root.locator('[data-block-id="block:builder-01-1"]').waitFor();
      await page.locator(".rr-pin").click();
      await page.locator('[data-block-id="block:workstation-2"]').waitFor();
      await keys("b");
      assert.deepEqual(await page.evaluate(() => window.sent), [["block:builder-01-1", "a"], ["block:workstation-2", "b"]]);
      await menu(page.locator(".rr-root").last());
      await action("slot.close").click();
      await page.locator(".rr-workspace").waitFor({ state: "detached" });
      assert.deepEqual(await page.evaluate(() => window.closes), []);
      await keys("c");
      assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), ["block:builder-01-1", "c"]);
      const closed = await page.evaluate(async () => {
        const app = window.__rexRuneApp;
        app.transport.connect = () => { throw new Error("Closed slot must not reopen"); };
        const calls = [];
        const peer = app.slots.selected;
        peer.connectTarget = id => calls.push(id);
        peer.loadTargets = opts => calls.push(opts.autoConnect);
        app.connectTarget("workstation");
        await app.loadTargets({ autoConnect: true });
        delete peer.connectTarget;
        delete peer.loadTargets;
        app.onDeactivate();
        const active = app.slots.selected.active;
        app.onActivate();
        return [active, app.slots.selected.active, app.getThemeId(), calls];
      });
      assert.deepEqual(closed, [false, true, "midnight", ["workstation", true]]);
      await page.evaluate(() => window.__rexRuneApp.dispose());
      assert.equal(await page.locator(".rr-root").count(), 0);
    });
    await runStep("Touch slots keep one key bar and leave the background terminal size alone", async () => {
      const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: browser.browserType().name() !== "firefox", hasTouch: true });
      phone.on("pageerror", err => errors.push(err.message));
      await phone.addInitScript(() => {
        Object.defineProperty(window, "visualViewport", { configurable: true, value: Object.assign(new EventTarget(), {
          height: 844, width: 390, offsetTop: 0, scale: 1,
        }) });
        localStorage.setItem("rex-rune-web.settings.v1", JSON.stringify({ renderer: "canvas2d" }));
      });
      await phone.goto("http://127.0.0.1:" + port + "/web/standalone/index.html");
      await phone.locator('[data-rr-ctl="slot-menu"]').tap();
      await phone.locator('[data-ctx-action="slot.add"]').last().tap();
      await phone.locator('[data-block-id="block:builder-01-1"] canvas').tap();
      const dimensions = await phone.evaluate(async () => {
        const app = window.__rexRuneApp;
        const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await settle();
        const pane = app.panes.get(app.focusedBlockId);
        const rows = pane.rows;
        visualViewport.offsetTop = 36;
        visualViewport.height = 490;
        visualViewport.dispatchEvent(new Event("resize"));
        await settle();
        const rect = app.slots.frame.getBoundingClientRect();
        return [app.keyboardOpen, app.slots.selected.keyboardOpen, rows === pane.rows, rect.top, rect.bottom];
      });
      assert.deepEqual(dimensions, [false, true, true, 36, 526]);
      assert.equal(await phone.locator(".rr-keybar:visible").count(), 1);
      await phone.locator(".rr-root").first().locator("canvas").tap();
      assert.equal(await phone.locator(".rr-root").first().locator(".rr-keybar:visible").count(), 1);
      await phone.close();
    });
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
