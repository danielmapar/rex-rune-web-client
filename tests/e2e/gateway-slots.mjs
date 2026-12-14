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
    // A server disconnect must withdraw its prompt without answering it on
    // a replacement connection. Close code 1000 suppresses reconnect.
    send(driver.socket, { ...prompt, id: "interrupted" });
    const option = page.getByText("First project", { exact: true });
    await option.waitFor();
    driver.socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
    await option.waitFor({ state: "hidden" });
    assert.equal(replies(driver).length, 1);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
