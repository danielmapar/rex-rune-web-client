import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

async function waitFor(condition, message) {
  const deadline = Date.now() + 8000;
  while (!condition() && Date.now() < deadline) await delay(20);
  assert.ok(condition(), message);
}

// The fixture deliberately returns identical session/window/block IDs on two
// distinct sockets. A tab or pending RPC must never leak across connections.
export async function exerciseGatewaySlots(browser, port, { connections, probes, send }) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.setDefaultTimeout(15000);
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto("http://127.0.0.1:" + port + "/web/standalone/index.html");
    await page.waitForSelector(".rr-pane-canvas");
    await page.evaluate(async () => {
      window.__rexRuneApp.dispose();
      const { mountRexRuneClient, GatewayRexTransport } = await import("/dist/rex-rune-client.js");
      const transport = new GatewayRexTransport({
        targetsUrl: "/slots/targets", wsBaseUrl: "/slots/ws", allowChoices: true,
      });
      window.__rexRuneApp = mountRexRuneClient(document.getElementById("app"), {
        configTargets: ["drv-1", "drv-2"], localTargetId: "drv-1", relayMethods: ["server.version"],
        transport, wasmUrl: "/dist/rex_rune_wasm.wasm",
      });
    });
    const tabs = page.locator(".rr-tab.active").filter({ hasText: "active-tab" });
    await tabs.first().waitFor();
    await page.locator('[data-rr-ctl="slot-menu"]').click();
    await page.locator('[data-ctx-action="slot.add"]').filter({ hasText: "Builder" }).click();
    await tabs.nth(1).waitFor();
    assert.deepEqual(connections.map(c => c.url), ["/slots/ws?target=drv-1", "/slots/ws?target=drv-2"]);
    assert.deepEqual(probes, ["drv-1", "drv-2", "drv-1", "drv-2"]);
    const [driver, builder] = connections;
    const rpc = () => page.evaluate(() => Promise.all(window.__rexRuneApp.slots.items.map(async slot =>
      (await slot.transport.rpc("server.version")).api_revision)));
    assert.deepEqual(await rpc(), [31, 31]);
    await page.waitForFunction(() => window.__rexRuneApp.slots.selected.config.sources().length === 2 && window.__rexRuneApp.slots.selected.panes.get("block:gw-1")?.hydrated);
    await page.locator(".rr-root").last().locator(".rr-pane-canvas").first().click();
    await page.evaluate(() => {
      window.typed = [];
      window.__rexRuneApp.slots.selected.transport.sendInput = (_, text) => { window.typed.push(text); return true; };
    });
    // Repeated keydown events are still one deliberate leader stroke.
    await page.keyboard.down("Control");
    await page.keyboard.down("b");
    await page.keyboard.down("b");
    await page.keyboard.up("b");
    await page.keyboard.up("Control");
    await page.keyboard.press("x");
    await page.getByRole("tab", { name: "Terminal", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    assert.deepEqual(await page.evaluate(() => window.typed), []);

    // Delay the actual gateway lifecycle and cross the ready boundary
    // halfway through a command. Neither its suffix nor Enter may leak.
    const lifecycle = { block_id: "block:gw-1", sub_gen: builder.messages.find(m => m.type === "subscribe" && m.blocks.length).sub_gens["block:gw-1"] };
    send(builder.socket, { ...lifecycle, type: "block.hydrating" });
    await page.waitForFunction(() => window.__rexRuneApp.slots.selected.panes.get("block:gw-1").hydrating);
    await page.keyboard.type("abc");
    send(builder.socket, { ...lifecycle, type: "block.hydrated" });
    await page.getByText("Input interrupted", { exact: true }).waitFor();
    await page.waitForFunction(() => window.__rexRuneApp.slots.selected.panes.get("block:gw-1").hydrated);
    await page.keyboard.type(" end of command");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await page.keyboard.type(" second line");
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(() => window.typed), []);
    await page.getByRole("button", { name: "Review terminal" }).click();
    await page.locator(".rr-root").last().locator(".rr-pane-canvas").first().click();
    // A session redraw must not reroute a search to the shell.
    await page.evaluate(() => window.__rexRuneApp.slots.selected._openFindBar());
    await page.keyboard.type("find");
    await page.evaluate(() => window.__rexRuneApp.slots.selected._renderAll({ focusTerminal: true }));
    await page.keyboard.type(" after redraw");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator(".rr-find-input:visible").inputValue(), "find after redraw");
    await page.keyboard.press("Escape");
    assert.deepEqual(await page.evaluate(() => window.typed), []);
    // A failed sequence must forward the tail without looking it up
    // again as a standalone shortcut or starting a second sequence.
    for (const key of ["b", "g", "b", "b"]) await page.keyboard.press("Control+" + key);
    await page.waitForFunction(() => window.typed.join("") === "\x07\x02");
    await page.evaluate(() => { window.typed = []; });
    await page.keyboard.press("Control+c");
    await page.waitForFunction(() => window.typed.join("") === "\x03");
    await page.evaluate(() => { window.typed = []; });
    await page.keyboard.press("Control+Shift+p");
    await page.locator(".rr-palette-input:visible").fill("Check build");
    await page.waitForFunction(() => [...document.querySelectorAll(".rr-palette-row")].filter(row => row.textContent.includes("Check build")).length === 2);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+j");
    await page.keyboard.press("r");
    await waitFor(() => driver.actionId, "Named action should run only on the trusted local socket");
    const { payload } = driver.messages.find(m => m.method === "client.action");
    assert.equal(payload.server, "Builder");
    assert.equal(payload.block_id, "block:gw-1");
    assert.equal(payload.session_id, "session:gw-1");
    assert.equal(payload.action, "check");
    assert.ok(!builder.messages.some(m => m.method === "client.action"));
    const call = (id, method, server = payload.servers[0].id) =>
      ({ type: "rex.event", payload: { type: "client_call_requested", payload: { call_id: id, server, method } } });
    const answers = () => driver.messages.filter(m => m.method === "client.reply");
    const versions = () => builder.messages.filter(m => m.method === "server.version").length;
    const count = versions();
    send(builder.socket, call("forgery", "server.version"));
    send(driver.socket, call("1", "server.version", "wrong"));
    send(driver.socket, call("2", "client.inspect"));
    await page.keyboard.press("a");
    assert.deepEqual(await page.evaluate(() => window.typed), []);
    send(driver.socket, call("3", "server.version"));
    await waitFor(() => answers().length === 3, "Action replies");
    assert.deepEqual(answers().map(a => a.payload.error?.code || a.payload.result.api_revision), ["refused", "refused", 31]);
    send(driver.socket, call("3", "server.version"));
    await waitFor(() => answers().length === 4, "Duplicate call refused");
    assert.equal(versions(), count + 1);
    send(driver.socket, { type: "rpc_result", id: driver.actionId, ok: true, payload: {} });
    await page.waitForFunction(() => window.typed.join("") === "a");
    const firstAction = driver.actionId;
    await page.keyboard.press("Control+j");
    await page.keyboard.press("r");
    await waitFor(() => driver.actionId !== firstAction, "Action spanning a browser blur");
    const secondServer = driver.messages.filter(m => m.method === "client.action").at(-1).payload.servers[0].id;
    await page.keyboard.type("queued");
    await page.evaluate(async () => {
      const s = window.__rexRuneApp.slots.selected;
      const { MODE_MOUSE_SGR } = await import("/dist/wasm-bridge.js");
      for (let n = 0; n < 500; n++) s._sendMouseSgr(s.focusedBlockId, n % 2 ? 35 : 65, n + 1, 1, true, MODE_MOUSE_SGR);
    });
    assert.equal(await page.evaluate(() => window.__rexRuneApp.slots.selected.config.pending.queue.length), 6);
    send(driver.socket, call("4", "server.version", secondServer));
    await waitFor(() => answers().length === 5, "First call before blur");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    send(driver.socket, call("5", "server.version", secondServer));
    await waitFor(() => answers().length === 6, "Second call after blur");
    assert.deepEqual(answers().slice(-2).map(a => a.payload.result?.api_revision), [31, 31]);
    send(driver.socket, { type: "rpc_result", id: driver.actionId, ok: true, payload: {} });
    await page.waitForFunction(() => window.__rexRuneApp.slots.selected.config.pending === null);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.locator(".rr-root").last().locator(".rr-pane-canvas").first().click();
    assert.deepEqual(await page.evaluate(() => window.typed), ["a"], "Blur discards typing but keeps the existing action's destination");

    // A second bound key during a slow action must never release a partial command.
    const previousAction = driver.actionId;
    await page.keyboard.press("Control+j");
    await page.keyboard.press("r");
    await waitFor(() => driver.actionId !== previousAction, "Second delayed action");
    await page.keyboard.press("Control+j");
    await page.keyboard.press("r");
    await page.keyboard.press("x");
    await page.keyboard.press("Enter");
    send(driver.socket, { type: "rpc_result", id: driver.actionId, ok: true, payload: {} });
    await page.getByRole("button", { name: "Review terminal" }).click();
    assert.deepEqual(await page.evaluate(() => window.typed), ["a"]);
    const interrupted = driver.actionId;
    await page.keyboard.press("Control+j");
    await page.keyboard.press("r");
    await waitFor(() => driver.actionId !== interrupted, "Hold input during paste");
    await page.keyboard.type("echo partial");
    await page.evaluate(() => {
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", { value: { getData: () => "text" } });
      window.__rexRuneApp.slots.selected.imeEl.dispatchEvent(ev);
    });
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.__rexRuneApp.slots.selected.config.pending?.failed);
    send(driver.socket, { type: "rpc_result", id: driver.actionId, ok: true, payload: {} });
    await page.getByRole("button", { name: "Review terminal" }).click();
    assert.deepEqual(await page.evaluate(() => window.typed), ["a"], "Refusing paste also discards prefix and Enter");
    const reads = () => driver.messages.filter(m => m.method === "client.keymap").length;
    const beforeReload = reads();
    send(driver.socket, { type: "rex.event", payload: { type: "keymap_changed", payload: { generation: 2 } } });
    await waitFor(() => reads() === beforeReload + 1, "Observed live keymap reload");
    await page.waitForFunction(() => !window.__rexRuneApp.config.loading);
    await page.keyboard.press("Control+Shift+Digit1");
    await page.getByRole("tab", { name: "Shortcuts", exact: true }).click();
    await page.getByText("/local/init.lua", { exact: true }).waitFor();
    await page.getByText("/remote/init.lua", { exact: true }).waitFor();
    await page.getByText(/Local Lua function keys are skipped/).waitFor();
    await page.getByRole("checkbox", { name: /Use this computer/ }).uncheck();
    assert.equal(await page.getByText("/local/init.lua", { exact: true }).count(), 0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+j");
    await page.getByRole("tab", { name: "Terminal", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    const prompt = { type: "choice.request", id: "project", title: "Project",
      choices: [{ id: "one", label: "First project" }, { id: "two", label: "Second project" }] };
    const replies = c => c.messages.filter(m => m.type === "choice.result");
    send(driver.socket, prompt); // Background slots cannot steal focus.
    await waitFor(() => replies(driver).length, "Background choice cancellation");
    assert.deepEqual(replies(driver), [{ type: "choice.result", id: "project", result: null }]);
    send(builder.socket, { ...prompt, id: "invalid", choices: [prompt.choices[0], prompt.choices[0]] });
    send(builder.socket, prompt);
    await page.getByText("First project", { exact: true }).waitFor();
    await page.keyboard.press("ArrowDown");
    await page.setViewportSize({ width: 600, height: 480 });
    await page.keyboard.press("Enter");
    await waitFor(() => replies(builder).length, "Selected choice reply");
    assert.deepEqual(replies(builder), [{ type: "choice.result", id: "project", result: "two" }]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator('[data-rr-ctl="slot-menu"]').last().click();
    await page.locator('[data-ctx-action="slot.close"]').click();
    await waitFor(() => builder.closed, "Closed second connection");
    assert.deepEqual(await rpc(), [31]);
    assert.equal(driver.closed, false);
    assert.equal(connections.length, 2);
    for (const c of connections) {
      assert.ok(c.messages.some(m => m.method === "server.version"));
      assert.deepEqual(c.messages.filter(m => /close|destroy|kill/.test(m.method || "")), []);
    }
    // Losing a prefix while a Rex action holds input must also discard
    // the rest of that command during an authenticated 4401 reconnect.
    await page.locator(".rr-pane-canvas").first().click();
    await page.evaluate(() => {
      const t = window.__rexRuneApp.transport;
      window.afterReconnect = [];
      t.sendInput = (_, text) => { window.afterReconnect.push(text); return true; };
      t.probeAuth = () => new Promise(resolve => { window.resumeProbe = () => resolve("ok"); });
    });
    // Key repeat while the Lua key is in flight coalesces with the first press.
    await page.keyboard.down("Control");
    await page.keyboard.down("h");
    await page.keyboard.down("h");
    await page.keyboard.up("h");
    await page.keyboard.up("Control");
    await waitFor(() => driver.keyId, "Lua key");
    await page.keyboard.type("ok");
    send(driver.socket, { type: "rpc_result", id: driver.keyId, ok: true, payload: { handled: true } });
    await page.waitForFunction(() => window.afterReconnect.join("") === "ok");
    assert.equal(driver.messages.filter(m => m.method === "client.key").length, 1);
    await page.evaluate(() => { window.afterReconnect = []; });
    await page.keyboard.press("Control+j");
    await page.keyboard.press("r");
    await page.keyboard.type("prefix");
    await page.waitForFunction(() => window.__rexRuneApp.config.pending?.queue.length === 6);
    driver.socket.end(Buffer.from([0x88, 0x02, 0x11, 0x31])); // 4401
    await page.waitForFunction(() => window.resumeProbe && window.__rexRuneApp.connState === "reconnecting");
    await page.keyboard.type("suffix");
    await page.keyboard.press("Enter");
    assert.ok(await page.evaluate(() => window.__rexRuneApp.reauthPoisoned.has("block:gw-1")));
    await page.evaluate(() => window.resumeProbe());
    await page.waitForFunction(() => {
      const s = window.__rexRuneApp;
      return s.connState === "connected" && s.panes.get("block:gw-1")?.hydrated && !s.reauthPoisoned.size;
    });
    await page.getByText("Input interrupted", { exact: true }).waitFor();
    await page.keyboard.type(" rest of command");
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(() => window.afterReconnect), []);
    await page.getByRole("button", { name: "Review terminal" }).click();
    await page.keyboard.type("ok");
    assert.equal(await page.evaluate(() => window.afterReconnect.join("")), "ok");
    // An ordinary dropped connection must also stop typing. Space,
    // Enter and the rest of a line cannot dismiss the warning.
    const dropped = connections.at(-1);
    dropped.socket.end(Buffer.from([0x88, 0x02, 0x03, 0xf3]));
    await page.waitForFunction(() => window.__rexRuneApp.connState === "reconnecting");
    await page.keyboard.type("echo");
    await page.getByText("Input interrupted", { exact: true }).waitFor();
    await page.waitForFunction(() => {
      const s = window.__rexRuneApp;
      return s.connState === "connected" && s.panes.get("block:gw-1")?.hydrated;
    });
    await page.keyboard.type(" suffix after reconnect");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => window.afterReconnect.join("")), "ok");
    await page.keyboard.press("Escape");
    await page.keyboard.type("again");
    assert.equal(await page.evaluate(() => window.afterReconnect.join("")), "okagain");
    const current = connections.at(-1);
    assert.notEqual(current, dropped);
    // A server disconnect must withdraw its prompt without answering it on
    // a replacement connection. Close code 1000 suppresses reconnect.
    send(current.socket, { ...prompt, id: "interrupted" });
    const option = page.getByText("First project", { exact: true });
    await option.waitFor();
    current.socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
    await option.waitFor({ state: "hidden" });
    assert.equal(replies(driver).length, 1);
    assert.equal(replies(current).length, 0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
