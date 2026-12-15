import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fontOptions, blinkPeriod } from "../../dist/appearance.js";
import { loadRexRuneWasm, MODE_CURSOR_STEADY } from "../../dist/wasm-bridge.js";
import { closePolicy, CloseHistory } from "../../dist/ui/closing.js";
import { allowedCall, scopedArgs, parseConfig, ConfigController } from "../../dist/ui/config.js";

test("legacy styles and installed weights apply to normal and bold variants", () => {
  const legacy = fontOptions({ fontStyle: "Bold Italic" });
  assert.deepEqual([legacy.italic, legacy.weight, legacy.bold], [true, 700, 900]);
  const next = fontOptions({ fontWeight: 400, fontWeights: [400, 500, 800, 900], fontFamily: "Mono, monospace",
    fallbackFonts: "Example Nerd Font, 漢字, bad;name" });
  assert.equal(next.bold, 800);
  assert.equal(next.fontFamily, 'Mono, "Example Nerd Font", "漢字", monospace');
  assert.equal(fontOptions({ fontWeight: 700, boldWeight: 700 }).bold, 700);
});

test("DECSCUSR preserves steady requests for each cursor style", async () => {
  const wasm = await loadRexRuneWasm(fs.readFileSync(new URL("../../dist/rex_rune_wasm.wasm", import.meta.url)));
  const h = wasm.createTerminal(80, 24, 100);
  try {
    for (const n of [1, 2, 3, 4, 5, 6, 0]) {
      wasm.feed(h, new TextEncoder().encode("\x1b[" + n + " q"));
      const cursor = wasm.cursorAndModes(h);
      assert.equal(cursor.cursorStyle, Math.ceil(n / 2) || 1);
      assert.equal(Boolean(cursor.modes & MODE_CURSOR_STEADY), n > 0 && n % 2 === 0);
    }
    assert.equal(blinkPeriod({}), 0);
    assert.equal(blinkPeriod({ blinkSpeed: "custom", blinkMs: 250 }), 400);
    assert.equal(blinkPeriod({ blinkSpeed: "custom", blinkMs: 10001 }), 10000);
  } finally { wasm.freeTerminal(h); }
});

test("only negotiated revisions choose undo fields, skip requires 33 and Off sends neither", async () => {
  assert.deepEqual(closePolicy(19, 60), {});
  assert.deepEqual(closePolicy(20, 120), { undoable: true });
  assert.deepEqual(closePolicy(32, 30), { undoable: true });
  assert.deepEqual(closePolicy(31, 0), {});
  assert.deepEqual(closePolicy(33, 30), { undoable_for_secs: 30 });
  assert.deepEqual(closePolicy(41, 0), {});
  assert.deepEqual(closePolicy(41, 0, true), { undoable_for_secs: 600 });
  const slot = { serverInfo: { apiRevision: 41 }, settings: { undoSeconds: 30 }, _rpc: async () => ({}) };
  const history = new CloseHistory(slot);
  await history.close({ method: "session.destroy", payload: {} });
  assert.ok(slot.undoAvailable);
  history.until[0] = performance.now() - 1;
  history.refresh();
  assert.equal(slot.undoAvailable, false);
});

test("local action relay enforces consent, method boundary, call budget, replay protection and one in flight", async () => {
  for (const name of ["client.action", "session.attach_all", "data.connect", "server.stop", "server.tailscale",
    "server.tailscale.login", "hosts.put", "hosts.remove", "session.bootstrap", "session.detach", "session.own_block", "session.disown_block"]) {
    assert.equal(allowedCall(name, {}, [name]), false);
    assert.equal(allowedCall("block.method", { method: name }, ["block.method:" + name]), false);
  }
  const replies = [], calls = [];
  let finish;
  const c = new ConfigController({ selectedTargetId: "pc", options: { localTargetId: "pc" },
    _rpc: async d => replies.push(d.payload) });
  c.value = parseConfig({ bindings: [] });
  c.relay = { current: () => true, id: "random", seen: new Set(), host: {
    options: { relayMethods: ["session.list"] }, _rpc: async (desc, timeout) => {
      assert.equal(timeout, 8000);
      calls.push(desc);
      if (calls.length === 1) await new Promise(resolve => { finish = resolve; });
      return {};
    },
  } };
  const ask = i => c.requested({ server: "random", call_id: String(i), method: "session.list" });
  const pending = ask(0);
  await ask(1);
  finish();
  await pending;
  await ask(0);
  for (let i = 2; i <= 65; i++) await ask(i);
  assert.equal(calls.length, 64);
  assert.deepEqual(replies.filter(r => r.error).map(r => r.call_id), ["1", "0", "65"]);
});

test("relay limits argument size and scope, input overflow discards the entire pending command", () => {
  const ctx = { session: "current", win: "one", pane: { blockId: "b" } };
  assert.ok(scopedArgs({ session_id: "current", args: { block_id: "b" } }, ctx));
  assert.ok(scopedArgs({ block_ids: ["b"], args: { session_ids: ["current"] } }, ctx));
  for (const bad of [{ block_ids: ["other"] }, { block_ids: [] }, { from_block_ids: ["b", "other"] },
    { args: { window_ids: ["two"] } }, { session_ids: "current" }, { args: [{ session_ids: ["elsewhere"] }] },
    { to_session_id: "other" }, { block_id: "other" }, { args: [{ window_id: "two" }] },
    { args: "x".repeat(65537) }, JSON.parse('{"__proto__":{}}'), ["not an object"]]) {
    assert.equal(scopedArgs(bad, ctx), false);
  }
  const c = new ConfigController({ _toast() {} });
  c.pending = { ctx, current: () => true, bytes: 0, queue: [] };
  c.buffer("b", "prefix", true);
  c.buffer("b", "x".repeat(16384), true);
  c.buffer("b", "\r", true);
  assert.deepEqual(c.pending.queue, []);
  assert.ok(c.pending.failed);
});
