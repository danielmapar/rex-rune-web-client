import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fontOptions, blinkPeriod } from "../../dist/appearance.js";
import { loadRexRuneWasm, MODE_CURSOR_STEADY } from "../../dist/wasm-bridge.js";
import { closePolicy, CloseHistory, refreshSource, transferTab } from "../../dist/ui/closing.js";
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

test("a stale relay replies with cancellation, never releases queued input and warns the operator", async () => {
  const commands = [], warnings = [];
  const hostCall = Promise.withResolvers(), action = Promise.withResolvers();
  const ctx = { session: "s", win: "w", pane: { blockId: "b" } };
  const slots = { items: [] };
  const local = new ConfigController({
    selectedTargetId: "pc", connState: "connected", connGen: 1, options: { localTargetId: "pc" },
    _rpc: async d => {
      commands.push(d);
      if (d.method === "client.action") return action.promise;
    },
  });
  const host = new ConfigController({
    slots, selectedTargetId: "host", connState: "connected", windowFocused: true, settings: {},
    options: { localTargetId: "pc", relayMethods: ["session.list", "session.new_split"] },
    _inputContext: () => ctx, _validInput: () => current, _sameDestination: () => current, hostLabel: () => "test",
    _toast: warning => warnings.push(warning), _sendPtyInput: () => assert.fail("stale input sent"),
    _rpc: d => { assert.equal(d.method, "session.list"); return hostCall.promise; },
  });
  slots.items.push({ config: local }, { config: host });
  local.value = parseConfig({ bindings: [] });
  let current = true;
  const done = host.run(local, "probe");
  const server = local.relay.id;
  assert.ok(scopedArgs({ session_id: "s", anchor_id: "b" }, ctx));
  await local.requested({ call_id: "1", server, method: "session.new_split", args: { session_id: "s", anchor_id: "other" } });
  assert.equal(commands.at(-1).payload.error.code, "refused");
  const waiting = local.requested({ call_id: "2", server, method: "session.list" });
  host.buffer("b", "partial", true);
  current = false;
  hostCall.resolve({ confidential: true });
  await waiting;
  assert.equal(commands.at(-1).method, "client.reply");
  assert.equal(commands.at(-1).payload.error.code, "cancelled");
  assert.ok(!("result" in commands.at(-1).payload));
  action.resolve();
  await done;
  assert.match(warnings.join(" "), /Input discarded/);
  assert.equal(host.pending, null);
});

test("changes during a keymap read coalesce and load the latest bindings", async () => {
  const first = Promise.withResolvers();
  let requests = 0;
  const config = new ConfigController({
    selectedTargetId: "pc", options: { localTargetId: "pc", configTargets: ["pc"] }, connState: "connected", slots: {},
    _rpc: async () => ++requests === 1 ? first.promise : { bindings: [{ keys: ["ctrl+a"], action: "latest" }] },
  });
  const ready = config.read();
  await config.read();
  await config.read();
  first.resolve({ bindings: [] });
  await ready;
  assert.equal(requests, 2);
  assert.equal(config.value.bindings[0].action, "latest");
});

test("closing other tabs on a background session leaves the active tab alone", async () => {
  const { RexRuneWorkspace } = await import("../../dist/ui/workspace.js");
  let confirm;
  const slot = {
    activeSessionId: "visible", activeWindowId: "front",
    views: new Map([["other", { windows: [{ window_id: "kept" }, { window_id: "closed" }] }]]),
    history: {
      request: (_sid, _ids, opts) => { confirm = opts.onConfirm; },
      close: async desc => assert.equal(desc.payload.window_id, "closed"),
    },
    _refreshSessionView() {}, _pruneOrphanPanes() {}, _renderAll() {}, _syncSubscriptions() {}, _toast() {},
  };
  RexRuneWorkspace.prototype._requestCloseOtherWindows.call(slot, "other", "kept", "Shell");
  await confirm();
  assert.equal(slot.activeWindowId, "front");
});

test("a failed clipboard write never claims copy or yank succeeded", async () => {
  const { RexRuneWorkspace } = await import("../../dist/ui/workspace.js");
  for (const label of ["Copied", "Yanked"]) {
    const messages = [];
    const slot = { _writeClipboard: async () => false, _toast: (...args) => messages.push(args) };
    await RexRuneWorkspace.prototype._copyText.call(slot, "text", label);
    assert.deepEqual(messages, [["Clipboard unavailable", "warn"]]);
  }
});

test("shared bindings match shifted symbols, leader keys and arbitrary modifier order", () => {
  const actions = [];
  const config = new ConfigController({
    selectedTargetId: "pc", options: { localTargetId: "pc" }, connState: "connected",
    windowFocused: true, _dispatchAction: name => actions.push(name),
  });
  config.value = parseConfig({ bindings: [
    { keys: ["ctrl+shift+1"], action: "client.settings" },
    { keys: ["ctrl+b", "%"], action: "client.tab.new" },
    { keys: ["shift+ctrl+g"], action: "client.search" },
  ] });
  assert.ok(config.key({ key: "!", code: "Digit1", shiftKey: true, ctrlKey: true }));
  assert.ok(config.key({ key: "b", ctrlKey: true }));
  assert.ok(config.key({ key: "%", shiftKey: true }));
  assert.ok(config.key({ key: "G", ctrlKey: true, shiftKey: true }));
  assert.deepEqual(actions, ["client.settings", "client.tab.new", "client.search"]);
  config.reset();
});

test("Rex Super leaves Ctrl+C alone and logical punctuation respects the active keyboard layout", () => {
  const actions = [];
  const config = new ConfigController({
    selectedTargetId: "local", options: { localTargetId: "local" }, connState: "connected",
    windowFocused: true, _dispatchAction: name => actions.push(name),
  });
  config.value = parseConfig({ bindings: [
    { keys: ["alt+g"], action: "client.search" },
    { keys: ["alt+1"], action: "client.tab.new" },
    { keys: ["ctrl+[KeyV]"], action: "client.settings" },
    { keys: ["super+c"], action: "client.settings" },
    { keys: ["ctrl+g"], action: "client.zoom.out" },
    { keys: ["ctrl+b", "?"], action: "client.search" },
    { keys: ["ctrl+b", "/"], action: "client.tab.new" },
    { keys: ["ctrl+shift+7"], action: "client.zoom.in" },
  ] });
  assert.ok(config.key({ key: "©", code: "KeyG", altKey: true }));
  assert.equal(actions.pop(), "client.search");
  assert.ok(config.key({ key: "¡", code: "Digit1", altKey: true }));
  assert.equal(actions.pop(), "client.tab.new");
  assert.ok(config.key({ key: "z", code: "KeyV", ctrlKey: true }));
  assert.equal(actions.pop(), "client.settings");
  assert.equal(config.key({ key: "c", ctrlKey: true }), undefined);
  assert.ok(config.key({ key: "п", code: "KeyG", ctrlKey: true }));
  assert.equal(actions.pop(), "client.zoom.out");
  assert.ok(config.key({ key: "c", metaKey: true }));
  for (const [key, code] of [["/", "Digit7"], ["?", "Minus"]]) {
    assert.ok(config.key({ key: "b", ctrlKey: true }));
    assert.ok(config.key({ key, code, shiftKey: true }));
  }
  assert.ok(config.key({ key: "/", code: "Digit7", ctrlKey: true, shiftKey: true }));
  assert.deepEqual(actions, ["client.settings", "client.tab.new", "client.search", "client.zoom.in"]);
  config.reset();
});

test("same-title Lua commands keep distinct owner and action identity", () => {
  const items = [];
  for (const id of ["local", "remote"]) {
    const slot = { slots: { items }, settings: {}, selectedTargetId: id, options: { localTargetId: "local" },
      connState: "connected", hostLabel: () => "Builder" };
    slot.config = new ConfigController(slot);
    slot.config.value = parseConfig({ bindings: [], actions: ["build", "build", "check"].map(name =>
      ({ name, title: "Run", kind: "lua" })) });
    items.push(slot);
  }
  const config = items[1].config;
  config.run = (owner, name) => [owner.slot.selectedTargetId, name];
  assert.deepEqual(config.commands().filter(c => c.label === "Run").map(c => c.action()),
    [["local", "build"], ["local", "check"], ["remote", "build"], ["remote", "check"]]);
});

test("last tab refresh accepts a removed source but propagates a real view error", async () => {
  const slot = { connGen: 3, sessionListSeq: 0, sessions: [], destroyedSessions: new Set(),
    _refreshSessionView: async () => { throw new Error("view unavailable"); },
    _rpc: async req => { assert.equal(req.method, "session.list"); return { sessions: [] }; },
    _applyAcceptedSessionList: async (_, seq, gen) => { assert.equal(gen, 3); assert.equal(seq, slot.sessionListSeq); },
  };
  await refreshSource(slot, "old", 3);
  slot.sessions.push({ session_id: "old" });
  await assert.rejects(refreshSource(slot, "old", 3), /view unavailable/);
  await refreshSource(slot, "old", 2);
  assert.equal(slot.sessionListSeq, 2);
});

test("initial read can be retried and failed reload preserves bindings until disconnect", async () => {
  let fail = true;
  const config = new ConfigController({
    options: { configTargets: ["pc"], localTargetId: "pc" }, selectedTargetId: "pc", connState: "connected",
    slots: {}, _rpc: async () => {
      if (fail) throw Error("unavailable");
      return { bindings: [{ keys: ["ctrl+g"], action: "client.settings" }] };
    },
  });
  await config.read();
  assert.equal(config.value, null);
  const reload = config.commands().find(c => c.label.startsWith("Reload"));
  fail = false;
  await reload.action();
  const valid = config.value;
  assert.equal(valid.bindings[0].action, "client.settings");
  fail = true;
  await config.read(true);
  assert.equal(config.value, valid);
  config.reset();
  assert.equal(config.value, null);
});

test("a source view update before transfer response cannot prune the moving pin", async () => {
  const slot = {
    serverInfo: { apiRevision: 41 }, connGen: 1, destroyedSessions: new Set(), pinned: new Map([["w","source"]]),
    views: new Map([["source", { windows: [{ window_id: "w" }] }]]),
    _rpc: async () => { slot.views.delete("source"); slot.pinned.delete("w"); },
    _refreshSessionView: async () => {}, _ensureActiveSelection() {}, _renderAll() {}, _syncSubscriptions() {},
  };
  await transferTab(slot, "source", "w", "destination", false);
  assert.equal(slot.pinned.get("w"), "destination");
});

test("failed action with buffered input stops typing for operator review", async () => {
  const ctx = { session: "s", pane: { blockId: "b" } };
  const call = Promise.withResolvers();
  let modal;
  const config = new ConfigController({
    options: { localTargetId: "pc" }, selectedTargetId: "pc", connState: "connected", windowFocused: true,
    _inputContext: () => ctx, _validInput: () => true, _rpc: () => call.promise, _toast() {},
    modals: { openInterrupted: onClose => { modal = onClose; } },
  });
  config.value = parseConfig({ bindings: [] });
  const running = config.run(config, "test");
  config.buffer("b", "prefix", true);
  call.reject(Error("interrupted"));
  await running;
  assert.equal(typeof modal, "function");
});

test("an overlapping bound key discards the rest of the command even when the RPC succeeds", async () => {
  const ctx = { session: "s", pane: { blockId: "b" } };
  const call = Promise.withResolvers(), shown = Promise.withResolvers();
  const requests = [], warnings = [];
  const config = new ConfigController({
    options: { localTargetId: "pc" }, selectedTargetId: "pc", connState: "connected", windowFocused: true,
    _inputContext: () => ctx, _validInput: () => true, _toast: text => warnings.push(text),
    _rpc: desc => { requests.push(desc); return call.promise; },
    _sendPtyInput: () => assert.fail("incomplete command sent"),
    modals: { openInterrupted: shown.resolve },
  });
  config.value = parseConfig({ bindings: [{ keys: ["ctrl+h"], action: "client.key.forward" }] });
  const key = { key: "h", ctrlKey: true };
  assert.ok(config.key(key));
  assert.ok(config.buffer("b", "partial", true));
  assert.ok(config.key(key));
  assert.ok(config.pending.failed);
  assert.ok(config.buffer("b", "x\r", true));
  assert.deepEqual(config.pending.queue, []);
  assert.deepEqual(requests.map(r => r.method), ["client.key"]);
  call.resolve({ handled: true });
  assert.equal(typeof await shown.promise, "function");
  ctx.copy = true;
  await config.run(config, "check");
  ctx.copy = false;
  config.relay = {};
  await config.run(config, "check");
  assert.match(warnings.at(-2), /Copy Mode/);
  assert.match(warnings.at(-1), /busy/);
  assert.equal(requests.length, 1);
});

test("pins survive during reconnect until a view or membership confirms removal", async () => {
  const { RexRuneWorkspace } = await import("../../dist/ui/workspace.js");
  const slot = {
    views: new Map(), panes: new Map(), pinned: new Map([["w", "s"], ["gone", "removed"]]),
    pendingProgramStatusSync: new Map(), syncedStatusBlocks: new Set(), activity: { pruneBlocks() {} },
    destroyedSessions: new Set(), sessionRevisions: new Map(), sessionEpochs: new Map(),
    inflightViewSessions: new Map(), sessionDestroyedAt: new Map(), attachedSessions: new Set(),
  };
  const prune = () => RexRuneWorkspace.prototype._pruneOrphanPanes.call(slot);
  prune();
  assert.equal(slot.pinned.size, 2);
  RexRuneWorkspace.prototype._reconcileSessionMembership.call(slot, [{ session_id: "s" }], 3);
  prune();
  assert.deepEqual([...slot.pinned], [["w", "s"]]);
  slot.views.set("s", { windows: [{ window_id: "w" }] });
  prune();
  assert.ok(slot.pinned.has("w"));
  slot.views.set("s", { windows: [] });
  prune();
  assert.equal(slot.pinned.size, 0);
});

test("destination refresh failure does not misreport a successful transfer", async () => {
  const warnings = [];
  const slot = {
    serverInfo: { apiRevision: 41 }, connGen: 1, destroyedSessions: new Set(), pinned: new Map([["w", "from"]]),
    views: new Map([["from", { windows: [{ window_id: "w" }] }]]), _rpc: async () => {},
    _navigationGuard: () => () => true,
    _refreshSessionView: async sid => { if (sid === "to") throw Error("offline"); },
    _ensureActiveSelection() {}, _renderAll() {}, _syncSubscriptions() {}, _toast: msg => warnings.push(msg),
  };
  await transferTab(slot, "from", "w", "to");
  assert.deepEqual([slot.pinned.get("w"), slot.activeSessionId, slot.activeWindowId], ["to", "to", "w"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^Tab moved/);
});

test("unchanged terminal fits skip work while zoom, pan, font and backing-store changes redraw", async () => {
  const { TerminalViewport } = await import("../../dist/appearance.js");
  const original = globalThis.window;
  globalThis.window = { devicePixelRatio: 1 };
  try {
    const sizes = [];
    class View extends TerminalViewport {
      _rebuildMetricsAndAtlas() {
        this.dpr = window.devicePixelRatio;
        this.cellCssW = 10;
        this.cellCssH = 20;
      }
      _resizeContext(w, h) { sizes.push([w, h]); }
    }
    const canvas = {};
    const view = new View(canvas, { padding: 0 });
    view._rebuildMetricsAndAtlas();
    const fit = (w = 400, h = 240) => {
      const result = view.fitToContainer(w, h);
      view._needsRepaint = false;
      return result;
    };
    assert.deepEqual(fit(), { cols: 40, rows: 12, repaint: true });
    assert.equal(fit().repaint, false);
    assert.equal(sizes.length, 1);
    view.setPanOffset(15, 30);
    assert.deepEqual(view.pointToCell(8, 11), { col: 2, row: 2 });
    assert.equal(fit().repaint, true);
    assert.deepEqual(view.pointToCell(8, 11), { col: 0, row: 0 });
    assert.ok(view.setFont({ weight: 500 }));
    assert.equal(fit().repaint, true);
    assert.equal(view.setFont({ weight: 500 }), false);
    assert.equal(fit().repaint, false);
    window.devicePixelRatio = 2;
    assert.ok(fit().repaint);
    assert.deepEqual(sizes.at(-1), [800, 480]);
    assert.ok(fit(401).repaint);
    assert.deepEqual(sizes.at(-1), [802, 480]);
    assert.equal(fit(401).repaint, false);
  } finally {
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  }
});

test("a failed refresh after Close Other Tabs is reported and a new connection gets no closes", async () => {
  const { RexRuneWorkspace } = await import("../../dist/ui/workspace.js");
  const warnings = [];
  let confirm, closed = 0;
  const slot = {
    connGen: 2, sessionListSeq: 0, destroyedSessions: new Set(),
    views: new Map([["s", { windows: ["a", "b", "c"].map(window_id => ({ window_id })) }]]),
    history: { request: (_sid, _blocks, opts) => { confirm = opts.onConfirm; }, close: async () => { closed++; } },
    _toast: text => warnings.push(text),
    _rpc: async () => { throw Error("offline"); },
    _refreshSessionView: async () => { throw Error("offline"); },
  };
  RexRuneWorkspace.prototype._requestCloseOtherWindows.call(slot, "s", "a", "Shell");
  await confirm();
  assert.equal(closed, 2);
  assert.match(warnings.pop(), /refresh/);
  slot.history.close = async () => { slot.connGen++; closed++; };
  await confirm();
  assert.equal(closed, 3);
});

test("a close without an intervening view event selects the server's neighbouring tab", async () => {
  const { RexRuneWorkspace } = await import("../../dist/ui/workspace.js");
  let confirm;
  const slot = {
    connGen: 1, activeSessionId: "s", activeWindowId: "c", sessions: [{ session_id: "s" }],
    views: new Map([["s", { active_window_id: "c", windows: ["a", "b", "c"].map(window_id => ({ window_id })) }]]),
    history: { request: (_sid, _blocks, opts) => { confirm = opts.onConfirm; }, close: async () => 0 },
    _refreshSessionView: async () => {
      slot.views.get("s").windows.pop();
      slot.views.get("s").active_window_id = "b";
    },
    _ensureActiveSelection: RexRuneWorkspace.prototype._ensureActiveSelection,
    _pruneOrphanPanes() {}, _renderAll() {}, _syncSubscriptions() {}, _toast() {},
  };
  RexRuneWorkspace.prototype._requestCloseWindow.call(slot, "s", "c", "Shell");
  await confirm();
  assert.equal(slot.activeWindowId, "b");
});

test("a blocked mode sequence cannot fall through to the root binding", () => {
  const config = new ConfigController({
    options: { localTargetId: "pc" }, selectedTargetId: "pc", connState: "connected", windowFocused: true,
    _dispatchAction: () => assert.fail("blocked key escaped to root"),
  });
  config.value = parseConfig({
    modes: [{ name: "nav", blocked: [["ctrl+h"]] }],
    bindings: [
      { keys: ["ctrl+j"], action: "client.mode.enter", args: { name: "nav" } },
      { keys: ["ctrl+h"], action: "client.settings" },
    ],
  });
  assert.ok(config.key({ key: "j", ctrlKey: true }));
  assert.ok(config.key({ key: "h", ctrlKey: true }));
  assert.equal(config.key({ key: "x" }), undefined);
});

test("a later tab choice wins over delayed split, float and undo replies", async () => {
  const { RexRuneWorkspace } = await import("../../dist/ui/workspace.js");
  const proto = RexRuneWorkspace.prototype;
  for (const action of ["_splitPane", "_newFloatingPane", "_undoClose"]) {
    const rpc = Promise.withResolvers();
    const slot = {
      connGen: 1, _navigation: 0, slots: { selectionEpoch: 1 }, _navigationGuard: proto._navigationGuard,
      activeSessionId: "s", activeWindowId: "first", focusedBlockId: "a", _splitPane: proto._splitPane,
      serverInfo: { apiRevision: 31 }, history: { until: [100], refresh() {} },
      _rpc: () => rpc.promise, _refreshSessionView: async () => ({}), _bootstrapSessions() {},
      _ensureFloatGeom() {}, _syncSubscriptions() {}, _renderAll({ focusTerminal }) { assert.equal(focusTerminal, false); },
      _toast: msg => assert.fail(msg),
    };
    const pending = proto[action].call(slot, "right");
    slot._navigation++;
    slot.activeWindowId = "other";
    slot.focusedBlockId = "b";
    rpc.resolve({ session_id: "s", window_id: "first", block_ids: ["new"] });
    await pending;
    assert.deepEqual([slot.activeWindowId, slot.focusedBlockId], ["other", "b"]);
  }
});

test("a delayed transfer updates the pin without undoing a later selection", async () => {
  const rpc = Promise.withResolvers();
  const slot = {
    serverInfo: { apiRevision: 41 }, connGen: 1, destroyedSessions: new Set(), pinned: new Map([["w", "from"]]),
    views: new Map([["from", { windows: [{ window_id: "w" }] }]]), _rpc: () => rpc.promise,
    _navigationGuard: () => () => slot.activeWindowId === "w", activeWindowId: "w", activeSessionId: "from",
    _refreshSessionView: async () => {}, _ensureActiveSelection() {}, _renderAll() {}, _syncSubscriptions() {},
  };
  const moving = transferTab(slot, "from", "w", "to");
  slot.activeWindowId = "later";
  rpc.resolve({});
  await moving;
  assert.deepEqual([slot.pinned.get("w"), slot.activeSessionId, slot.activeWindowId], ["to", "from", "later"]);
});

test("mouse motion cannot overflow an authentication refresh or release a stale command", async () => {
  const { RexRuneWorkspace } = await import("../../dist/ui/workspace.js");
  const s = Object.create(RexRuneWorkspace.prototype);
  const pane = { blockId: "p", mounted: true };
  let warnings = 0;
  Object.assign(s, {
    config: { buffer: () => false }, cursorClock: { reset() {} }, _isCopyMode: () => false,
    panes: new Map([["p", pane]]), connState: "reconnecting", _utf8Enc: new TextEncoder(),
    reauthBufferable: new Set(["p"]), reauthPoisoned: new Set(), reauthWarnedBlocks: new Set(),
    reauthInputQueue: new Map(), _markOperatorActivity() {}, _inputContext: () => ({ pane }),
    _toast() {}, _interruptInput: () => { warnings++; },
    transport: { sendInput: () => assert.fail("expired text must be discarded") },
  });
  s._sendPtyInput("p", "text");
  for (let i = 0; i < 500; i++) s._sendPtyInput("p", "\x1b[<35;1;2M", { follow: false });
  const entry = s.reauthInputQueue.get("p");
  assert.deepEqual(entry.chunks, ["text"]);
  entry.createdAt -= 6000;
  s.connState = "connected";
  s._flushReauthInput("p");
  assert.equal(warnings, 1);
  assert.equal(s.reauthInputQueue.size, 0);
});
