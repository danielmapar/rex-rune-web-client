// Isolated test only. Keep a single control socket so that Undo Close and
// client.reply reach the client that initiated each operation.
import assert from "node:assert/strict";
import { once } from "node:events";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { DEFAULT_SHORTCUTS } from "../../dist/keymap.js";
import { ConfigController } from "../../dist/ui/config.js";
import { closePolicy } from "../../dist/ui/closing.js";
import { getSessionWindows, getWindowId, rexRpc } from "../../dist/rex-schema.js";

const { ws: WebSocket } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");
const endpoint = `ws+unix://${homedir()}/.local/state/rex/run/server.sock:/api/control`;

async function exercise(max) {
  const ws = new WebSocket(endpoint, "rex.control.v1");
  await once(ws, "open");
  const send = msg => ws.send(JSON.stringify(msg));
  try {
    send({ type: "hello", api_revision: max, api_min_revision: 31, client: { kind: "app", platform: "web", name: "test" } });
    const welcome = JSON.parse((await once(ws, "message"))[0]);
    assert.equal(welcome.type, "welcome");
    const revision = welcome.api_revision;
    if (max === 33) assert.equal(revision, 33);
    let next = 0;
    const calls = new Map(), methods = [];
    const changed = Promise.withResolvers();
    let defaults;
    const rpc = ({ method, payload }) => new Promise((resolve, reject) => {
      const id = String(++next);
      methods.push(method);
      calls.set(id, { resolve, reject });
      send({ type: "request", id, method, payload });
    });
    ws.on("message", raw => {
      const { id, type, payload, error } = JSON.parse(raw);
      if (type === "event") {
        if (payload.type === "keymap_changed") changed.resolve(payload.payload.generation);
        if (payload.type === "client_call_requested") void local.config.requested(payload.payload);
        return;
      }
      const call = calls.get(id);
      calls.delete(id);
      if (error) call.reject(new Error(error.code + ": " + error.message));
      else call.resolve(payload);
    });

    const { session_id: session } = await rpc(rexRpc.createSession("wire-" + revision));
    const { view } = await rpc({ method: "session.attach", payload: { session_id: session } });
    const win = getSessionWindows(view)[0];
    const ctx = { session, win: getWindowId(win), pane: { blockId: win.focused_block_id } };
    const { window_id: tab } = await rpc(rexRpc.newWindow(session, "undo"));
    await rpc(rexRpc.closeWindow(session, tab, closePolicy(revision, 120)));
    const restored = await rpc(rexRpc.undoClose());
    assert.equal(restored.window_id, tab);

    const slots = { items: [] };
    const make = id => {
      const slot = {
        slots, selectedTargetId: id, options: { localTargetId: "local", configTargets: ["local"], relayMethods: ["session.list"] },
        settings: {}, windowFocused: true, connState: "connected", _rpc: rpc, hostLabel: () => "Host",
        _validInput: () => true, _inputContext: () => ctx,
        _toast: message => assert.fail(message),
      };
      slot.config = new ConfigController(slot);
      slots.items.push(slot);
      return slot;
    };
    const local = make("local"), remote = make("remote");
    local._rpc = async desc => {
      const result = await rpc(desc);
      if (desc.method === "client.keymap") defaults = result.bindings;
      return result;
    };
    await local.config.read();
    for (const shortcut of DEFAULT_SHORTCUTS.filter(item => item.keys)) {
      assert.ok(defaults.some(b => b.action === shortcut.id && b.keys.join(" ") === shortcut.keys), shortcut.keys);
    }
    assert.ok(local.config.value.bindings.every(b => b.action));
    await rpc({ method: "server.config_reload", payload: {} });
    assert.ok(await changed.promise);
    await local.config.read();
    const config = local.config.value;
    assert.ok(config.bindings.some(b => b.keys === "ctrl+g" && b.action === "list_probe"));
    assert.ok(config.actions.some(a => a.name === "list_probe"));
    let handled;
    local._rpc = async desc => {
      const reply = await rpc(desc);
      if (desc.method === "client.key") handled = reply.handled;
      return reply;
    };
    for (const [key, code] of [["h", "KeyH"], ["7", "Digit7"], ["ArrowUp", "ArrowUp"], ["/", "Slash"]]) {
      handled = false;
      await local.config.run(local.config, "client.key.forward", {}, { key, code, ctrlKey: true });
      assert.equal(handled, true, code);
    }
    await local.config.run(local.config, "client.key.forward", {}, { key: "y", code: "KeyY", ctrlKey: true });
    assert.equal(handled, false);
    const multi = config.bindings.find(b => b.keys === "ctrl+b x");
    assert.deepEqual(multi.prefix, ["ctrl+b"]);
    await local.config.run(local.config, "client.key.forward", {}, { key: "x", code: "KeyX" }, multi.prefix);
    assert.equal(handled, true);
    console.log("PASS real Lua keys, declined key and multi-key prefix", revision);
    await remote.config.run(local.config, "list_probe");
    assert.deepEqual(methods.slice(-3), ["client.action", "session.list", "client.reply"]);
    console.log("PASS WELCOME", revision, "default shortcuts, keymap_changed, Undo Close restoration, Lua key, named action and relay reply");
    return revision;
  } finally {
    ws.close();
  }
}

if (await exercise(41) >= 33) await exercise(33);
