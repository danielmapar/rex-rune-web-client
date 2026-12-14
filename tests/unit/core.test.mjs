import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  COPY_ACT_SEARCH_FWD,
  COPY_ACT_YANK,
  EV_BELL,
  EV_OSC_7501,
  EV_OSC_9_4,
  EV_SYNC_ACTIVE,
  EV_TITLE,
  MAX_IO_BYTES,
  loadRexRuneWasm,
} from "../../web/src/wasm-bridge.js";
import {
  FRAME_INPUT,
  FRAME_OUTPUT,
  containsControlChars,
  decodeBinaryFrame,
  decodeRexPwdUrl,
  encodeInputFrame,
  encodeKeyEvent,
  fuzzyScore,
  hasEmbeddedCredentials,
  isSafeTerminalLink,
  needsPasteConfirm,
  normalizeProgressState,
  parseOsc7501,
  resolveSessionLabel,
  resolveTabLabel,
  sanitizeDisplayText,
  sanitizePasteText,
  shellQuoteArg,
} from "../../web/src/protocol.js";
import {
  collectWindowBlocks,
  getActiveWindow,
  getSessionId,
  getWindowId,
  resizeAnchorsForSplit,
  resolveRenderLayout,
  rexRpc,
} from "../../web/src/rex-schema.js";
import {
  GatewayRexTransport,
  MockRexTransport,
  resolveGatewayWsUrl,
  unwrapRexEventFrame,
} from "../../web/src/transport.js";
import { parseGhosttyTheme, REX_THEMES } from "../../web/src/themes.js";
import { matchShortcut, formatChord } from "../../web/src/keymap.js";
import { ActivityTracker } from "../../web/src/ui/activity.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WASM_BYTES = fs.readFileSync(path.join(ROOT, "target/wasm32-unknown-unknown/release/rex_rune_wasm.wasm"));

test("Rust WASM engine parses VT, SGR colon truecolor, OSC, Search, Vim Copy Mode, and enforces IO bounds", async () => {
  const wasm = await loadRexRuneWasm(WASM_BYTES);
  const h = wasm.createTerminal(80, 24, 10_000);
  try {
    const mask = wasm.feed(
      h,
      "\x1b]2;build-tab\x07\x1b]133;A\x07\x1b[1;38:2::88:166:255mhello rex 世界\x1b[0m\r\n" +
      "\x1b]8;;https://example.com\x07link\x1b]8;;\x07 \x1b]8;;javascript:alert(1)\x07bad\x1b]8;;\x07\r\n" +
      "\x1b]52;c;cHduZWQ=\x07\x1b]9;4;1;75\x07\x1b]7501;{\"state\":\"waiting\",\"detail\":\"Approve PR\"}\x07\x07",
    );
    assert.ok((mask & EV_TITLE) !== 0);
    assert.ok((mask & EV_BELL) !== 0);
    assert.ok((mask & EV_OSC_9_4) !== 0);
    assert.ok((mask & EV_OSC_7501) !== 0);

    const events = wasm.drainEvents(h);
    assert.ok(events.some((e) => e.t === "title" && e.v === "build-tab"));
    assert.ok(events.some((e) => e.t === "progress" && e.s === 1 && e.p === 75));
    assert.ok(events.some((e) => e.t === "osc7501"));
    assert.ok(!JSON.stringify(events).includes("cHduZWQ="));

    wasm.prepareRender(h);
    assert.equal(wasm.hyperlinkAt(h, 1, 0), "https://example.com");
    assert.equal(wasm.hyperlinkAt(h, 1, 5), null);

    // Case-insensitive vs case-sensitive search + truncation flag
    assert.equal(wasm.search(h, "HELLO REX", false), 1);
    assert.equal(wasm.searchTruncated(h), false);
    assert.equal(wasm.search(h, "HELLO REX", true), 0);
    wasm.clearSearch(h);

    // Vim Copy Mode yank + search handoff
    wasm.enterCopyMode(h);
    wasm.copyModeKey(h, "k", false);
    wasm.copyModeKey(h, "k", false);
    wasm.copyModeKey(h, "0", false);
    wasm.copyModeKey(h, "v", false);
    wasm.copyModeKey(h, "e", false);
    const act = wasm.copyModeKey(h, "y", false);
    assert.equal(act, COPY_ACT_YANK);
    assert.equal(wasm.takeCopyYank(h), "hello");

    wasm.enterCopyMode(h);
    assert.equal(wasm.copyModeKey(h, "/", false), COPY_ACT_SEARCH_FWD);
    wasm.setCopySearchDir(h, true);
    wasm.exitCopyMode(h);

    // EV_SYNC_ACTIVE accurately tracks final sync state across chunks
    const m1 = wasm.feed(h, "\x1b[?2026hchunk1");
    assert.ok((m1 & EV_SYNC_ACTIVE) !== 0);
    const m2 = wasm.feed(h, "chunk2\x1b[?2026l");
    assert.equal(m2 & EV_SYNC_ACTIVE, 0);

    // Oversized single IO payload fails closed with RangeError
    assert.throws(() => wasm.search(h, "x".repeat(MAX_IO_BYTES + 16)), RangeError);
  } finally {
    wasm.freeTerminal(h);
  }
});

test("Canonical Rex 1.0.1 rev-31 schema adapters & strict RPC request builders", () => {
  const sampleView = {
    session_id: "session:abc",
    label: "dev",
    revision: 7,
    active_window_id: "window:w1",
    windows: [
      {
        window_id: "window:w1",
        label: "main",
        focused_block_id: "block:b2",
        zoomed_block_id: null,
        layers: [
          {
            kind: "tiled",
            state: "normal",
            layout: {
              split: {
                direction: "horizontal",
                ratio: 0.5,
                before: { block_id: "block:b1" },
                after: { block_id: "block:b2" },
              },
            },
            blocks: [
              { block_id: "block:b1", label: "editor" },
              { block_id: "block:b2", label: "logs" },
            ],
          },
        ],
      },
    ],
  };

  assert.equal(getSessionId(sampleView), "session:abc");
  const win = getActiveWindow(sampleView);
  assert.equal(getWindowId(win), "window:w1");
  const blocks = collectWindowBlocks(win);
  assert.equal(blocks.length, 2);
  const root = resolveRenderLayout(win);
  assert.ok(root.split);
  const anchors = resizeAnchorsForSplit(root.split);
  assert.deepEqual(anchors, {
    direction: "horizontal",
    before_block_id: "block:b1",
    after_block_id: "block:b2",
  });

  // Undoable close payloads & strict field sets
  assert.deepEqual(rexRpc.closeWindow("session:abc", "window:w1"), {
    method: "session.close_window",
    payload: { session_id: "session:abc", window_id: "window:w1", undoable: true },
  });
  assert.deepEqual(rexRpc.closeBlock("session:abc", "block:b1"), {
    method: "block.close",
    payload: { session_id: "session:abc", block_id: "block:b1", undoable: true },
  });
  assert.deepEqual(rexRpc.destroySession("session:abc"), {
    method: "session.destroy",
    payload: { session_id: "session:abc", undoable: true },
  });
  assert.deepEqual(rexRpc.transferWindow("session:a", "window:w1", "session:b"), {
    method: "session.transfer_window",
    payload: { session_id: "session:a", window_id: "window:w1", to_session_id: "session:b", focus: true },
  });
  assert.deepEqual(rexRpc.newSplit("session:a", "block:b1", "down"), {
    method: "session.new_split",
    payload: {
      session_id: "session:a",
      anchor_id: "block:b1",
      direction: "vertical",
      side: "after",
      layout: { block: { flavor: "com.superlogical.terminal.shell" } },
      focus: true,
    },
  });
});

test("GatewayRexTransport constructor validation and MockRexTransport rev-31 contract", async () => {
  assert.throws(() => new GatewayRexTransport(), /requires explicit targetsUrl and wsBaseUrl/);
  const gw = new GatewayRexTransport({ targetsUrl: "/api/targets", wsBaseUrl: "/api/ws" });
  assert.equal(gw.targetsUrl, "/api/targets");

  const mock = new MockRexTransport();
  const list = await mock.rpc("session.list", {});
  assert.equal(list.sessions.length, 2);
  const sid = list.sessions[0].session_id;
  const view = await mock.rpc("session.view", { session_id: sid });
  assert.equal(view.session_id, sid);
  assert.ok(Array.isArray(view.windows[0].layers));

  // Strict rejection of unknown methods and invalid rev-31 arguments
  await assert.rejects(() => mock.rpc("unknown.method", {}), /unknown RPC method/);
  await assert.rejects(() => mock.rpc("session.attach_all", { event_scope: "lifecycle" }), /event_scope/);
  await assert.rejects(() => mock.rpc("session.move", { session_id: sid, before_session_id: sid }), /cannot match/);
  await assert.rejects(() => mock.rpc("session.new_split", { session_id: sid }), /requires anchor_id/);
  await assert.rejects(() => mock.rpc("session.own_block", { session_id: sid }), /requires non-empty string block_ids/);
  await assert.rejects(() => mock.rpc("session.own_block", { session_id: sid, block_ids: [null] }), /requires non-empty string block_ids/);
  await assert.rejects(() => mock.rpc("session.own_block", { session_id: sid, block_ids: ["b1"], mode: "" }), /mode must be/);
  await assert.rejects(
    () => mock.rpc("session.resize_pane", { session_id: sid, direction: "horizontal", before_block_id: "b1", after_block_id: "b2", ratio: 99 }),
    /ratio in \(0, 1\)/,
  );
  // Newly created tabs must NEVER collide with seeded IDs (P2-10)
  const newWin = await mock.rpc("session.new_window", { session_id: sid, window_label: "extra", layout: { block: { flavor: "com.superlogical.terminal.shell" } } });
  assert.notEqual(newWin.window_id, "window:workstation-2");
  // Authentic rev-31 pwd (file:// URL), shellQuoteArg (`=` quoted), ports (top-level processes[] joined by pid), & untrusted resume
  const pwdRes = await mock.rpc("block.method", { session_id: sid, block_id: "block:workstation-1", method: "pwd", args: {} });
  assert.equal(decodeRexPwdUrl(pwdRes.pwd), "/workspace/rex-rune-web-client");
  assert.equal(decodeRexPwdUrl("file://buildhost/srv/my%20app"), "/srv/my app");
  assert.equal(shellQuoteArg("echo hi; ls"), "'echo hi; ls'");
  assert.equal(shellQuoteArg("FOO=bar"), "'FOO=bar'");
  const portsRes = await mock.rpc("block.method", { session_id: sid, block_id: "block:workstation-1", method: "ports", args: {} });
  assert.equal(portsRes.status, "ok");
  assert.equal(portsRes.ports[0].protocol, "tcp");
  assert.equal(portsRes.ports[0].pid, 4120);
  assert.ok(Array.isArray(portsRes.processes) && portsRes.processes[0].pid === 4120);
  const resRes = await mock.rpc("block.method", { session_id: sid, block_id: "block:workstation-1", method: "program_resume_records", args: {} });
  assert.equal(resRes.records[1].trusted, undefined);
  assert.equal(resRes.records[1].untrusted_reason, "no_rule");

  // Gateway URL resolution: relative, http(s)://, and ws(s):// NEVER double-prefix!
  assert.equal(resolveGatewayWsUrl("/api/ws", "node-1", "https://example.test/app/"), "wss://example.test/api/ws?target=node-1");
  assert.equal(resolveGatewayWsUrl("https://example.test/custom/ws", "node-1", "https://example.test/app/"), "wss://example.test/custom/ws?target=node-1");
  assert.equal(resolveGatewayWsUrl("http://127.0.0.1:8080/ws?v=2", "n 1", "http://127.0.0.1:8080/"), "ws://127.0.0.1:8080/ws?v=2&target=n+1");

  // Authentic Rex 1.0.1 + gateway `rex.event` nested envelope unwrapping
  const gwDestroyed = unwrapRexEventFrame({
    type: "rex.event",
    seq: 42,
    payload: { type: "session_destroyed", payload: { session_id: "session:gone" } },
  });
  assert.equal(gwDestroyed.name, "session_destroyed");
  assert.equal(gwDestroyed.payload.session_id, "session:gone");

  // Authentic Rex 1.0.1 rev-31 + gateway `rex.event` nested `block_event` (`{ block_id, creator_name, name, payload }`)
  const gwProgStatus = unwrapRexEventFrame({
    type: "rex.event",
    seq: 43,
    payload: {
      type: "session_event",
      payload: {
        session_id: "session:s1",
        event: {
          type: "block_event",
          payload: {
            block_id: "block:b1",
            creator_name: "com.superlogical.terminal",
            name: "program_status_changed",
            payload: {
              id: "build",
              record: { state: "blocked", kind: "permission", title: "Approve", msg: "Waiting on user" },
            },
          },
        },
      },
    },
  });
  assert.equal(gwProgStatus.name, "program_status_changed");
  assert.equal(gwProgStatus.payload.session_id, "session:s1");
  assert.equal(gwProgStatus.payload.block_id, "block:b1");
  assert.equal(gwProgStatus.payload.record.state, "blocked");

  const gwProgRemoved = unwrapRexEventFrame({
    type: "rex.event",
    seq: 44,
    payload: {
      type: "session_event",
      payload: {
        session_id: "session:s1",
        event: {
          type: "block_event",
          payload: {
            block_id: "block:b1",
            creator_name: "com.superlogical.terminal",
            name: "program_status_removed",
            payload: { ids: ["build"], reason: "explicit" },
          },
        },
      },
    },
  });
  assert.equal(gwProgRemoved.name, "program_status_removed");
  assert.equal(gwProgRemoved.payload.block_id, "block:b1");
  assert.deepEqual(gwProgRemoved.payload.ids, ["build"]);

  // MockRexTransport `session.float_block` + `session.move_block` docking contract
  const spRes = await mock.rpc("session.new_split", {
    session_id: sid,
    anchor_id: "block:workstation-1",
    direction: "horizontal",
    side: "after",
    layout: { block: { flavor: "com.superlogical.terminal.shell" } },
  });
  const floatBid = spRes.block_ids[0];
  await mock.rpc("session.float_block", { session_id: sid, block_id: floatBid });
  const floatedView = await mock.rpc("session.view", { session_id: sid });
  assert.ok(floatedView.windows[0].layers.some((l) => l.kind === "floating" && l.blocks.some((b) => b.block_id === floatBid)));
  await mock.rpc("session.move_block", {
    session_id: sid,
    block_id: floatBid,
    anchor_block_id: "block:workstation-1",
    direction: "horizontal",
    side: "after",
  });
  const dockedView = await mock.rpc("session.view", { session_id: sid });
  assert.equal(dockedView.windows[0].layers.some((l) => l.kind === "floating"), false);
  assert.ok(collectWindowBlocks(dockedView.windows[0]).some((b) => b.block_id === floatBid));

  const gwNoise = unwrapRexEventFrame({
    type: "rex.event",
    seq: 45,
    payload: {
      type: "session_event",
      payload: {
        session_id: "session:s1",
        event: {
          type: "block_event",
          payload: { block_id: "block:b1", creator_name: "com.superlogical.terminal", name: "output_idle", payload: {} },
        },
      },
    },
  });
  assert.equal(gwNoise.name, "block_event");

  // GatewayRexTransport mock-WebSocket wire envelope test
  const sentFrames = [];
  const origWs = globalThis.WebSocket;
  const origWin = globalThis.window;
  let activeSock = null;
  class FakeWebSocket extends EventTarget {
    static OPEN = 1;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 1;
      this.binaryType = "";
      activeSock = this;
    }
    send(data) { sentFrames.push(data); }
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = FakeWebSocket;
  globalThis.window = { location: { href: "https://example.test/v2/terminal/", protocol: "https:", host: "example.test" } };
  try {
    let readyInfo = null;
    const lifecycle = [];
    const events = [];
    gw.setHandlers({
      onReady: (info) => { readyInfo = info; },
      onBlockLifecycle: (m) => lifecycle.push(m),
      onEvent: (name, payload) => events.push({ name, payload }),
    });
    gw.connect("node-1");
    assert.equal(activeSock.url, "wss://example.test/api/ws?target=node-1");

    const emitJson = (obj) => activeSock.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(obj) }));
    emitJson({ type: "ready", server: { client_id: "client:gw-9", rex_version: "1.0.1", api_revision: 31 } });
    assert.equal(readyInfo.client_id, "client:gw-9");
    assert.equal(readyInfo.gatewayManagedHydration, true);

    const rpcPromise = gw.rpc("session.list", {});
    const reqMsg = JSON.parse(sentFrames.pop());
    assert.equal(reqMsg.type, "rpc");
    assert.equal(reqMsg.method, "session.list");
    emitJson({ type: "rpc_result", id: reqMsg.id, ok: true, payload: { sessions: [] } });
    assert.deepEqual(await rpcPromise, { sessions: [] });

    const errPromise = gw.rpc("block.event", {});
    const errReq = JSON.parse(sentFrames.pop());
    emitJson({ type: "rpc_result", id: errReq.id, ok: false, error: { code: "method_not_allowed", message: "blocked", unconfirmed: true } });
    await assert.rejects(errPromise, (e) => e.code === "method_not_allowed" && e.unconfirmed === true);

    gw.subscribe("session:1", ["block:1"], { "block:1": 2 });
    assert.deepEqual(JSON.parse(sentFrames.pop()), {
      type: "subscribe",
      session_id: "session:1",
      blocks: ["block:1"],
      sub_gens: { "block:1": 2 },
    });

    emitJson({ type: "session_event", payload: { session_id: "session:1", event: { type: "window_labeled", window_id: "window:1" } } });
    assert.equal(events[0].name, "window_labeled");
    assert.equal(events[0].payload.session_id, "session:1");
    emitJson({ type: "block.hydrating", block_id: "block:1" });
    emitJson({ type: "block.write_error", block_id: "block:1", message: "too large" });
    emitJson({ type: "block.hydrated", block_id: "block:1" });
    assert.equal(lifecycle.length, 3);
    gw.disconnect();
  } finally {
    globalThis.WebSocket = origWs;
    globalThis.window = origWin;
  }
});

test("Protocol framing, label fallbacks, paste sanitization, and keyboard encoding", () => {
  const frame = encodeInputFrame("blk-1", "ls\r");
  assert.equal(frame[0], FRAME_INPUT);
  const out = new Uint8Array([FRAME_OUTPUT, 5, ...new TextEncoder().encode("blk-1ok")]);
  const decoded = decodeBinaryFrame(out);
  assert.equal(decoded.blockId, "blk-1");
  assert.equal(new TextDecoder().decode(decoded.data), "ok");

  assert.equal(resolveTabLabel({ label: null }, 0), "Tab 1");
  assert.equal(resolveTabLabel({ label: "   ", layout: { block: { block_id: "b1", label: "nvim" } } }, 0), "nvim");
  assert.equal(resolveTabLabel({ label: "backend\u202E" }, 2), "backend");
  assert.equal(resolveSessionLabel({ session_id: "session:abcdef1234", label: null }, 0), "Session abcdef");

  assert.equal(isSafeTerminalLink("https://example.com/docs"), true);
  assert.equal(isSafeTerminalLink("javascript:alert(1)"), false);
  assert.equal(isSafeTerminalLink("file:///etc/passwd"), false);
  assert.equal(hasEmbeddedCredentials("https://trusted.com@evil.example/path"), true);
  assert.equal(hasEmbeddedCredentials("https://example.com/path"), false);

  // Bracketed-paste ESC breakout & BiDi stripping
  const sanitized = sanitizePasteText("echo hi\x1b[201~; rm -rf /\u202E\u0000");
  assert.equal(sanitized.stripped, true);
  assert.ok(!sanitized.text.includes("\x1b"));
  assert.ok(!sanitized.text.includes("\u202E"));
  assert.equal(needsPasteConfirm(sanitized.text, sanitized.stripped), true);
  assert.equal(needsPasteConfirm("line1\nline2", false), true);
  assert.equal(needsPasteConfirm("ls -la", false), false);
  assert.equal(containsControlChars("safe/path"), false);
  assert.equal(containsControlChars("bad\r\npath"), true);
  assert.equal(sanitizeDisplayText("hi\x07\u202Eworld"), "hiworld");

  const act = parseOsc7501('{"state":"needs_input","detail":"Review diff"}');
  assert.equal(act.state, "waiting");
  assert.equal(act.detail, "Review diff");

  // Official Rex 1.0.1 colon-separated OSC 7501 grammar: base64 title/msg, support queries (`?`), `state=clear` subtree,
  // unknown/missing state ignored, malformed base64/ID/controls discarded, & legacy `;` (S3-R7-P2-2 / S3-R7-P3-3)
  assert.equal(parseOsc7501("?"), null);
  assert.equal(parseOsc7501("?version"), null);
  assert.equal(parseOsc7501("state=unknown_future"), null);
  assert.equal(parseOsc7501("id=foo:title=QXBw"), null);
  assert.equal(parseOsc7501("id=bad//id:state=working"), null);
  assert.equal(parseOsc7501("id=x:state=working:title=%%%not_b64%%%"), null);
  assert.equal(parseOsc7501("state=working\x07"), null);
  // Raw leading/trailing C0, DEL, and C1 control characters rejected BEFORE trimming (S4-R8-P3-01)
  assert.equal(parseOsc7501("state=clear\t"), null);
  assert.equal(parseOsc7501("\nstate=clear"), null);
  assert.equal(parseOsc7501("state=clear:kind=x\u0085y"), null);
  const colonAct = parseOsc7501("id=build/test:state=blocked:kind=permission:title=QXBwcm92ZQ==:msg=V2FpdGluZyBvbiB1c2Vy");
  assert.equal(colonAct.id, "build/test");
  assert.equal(colonAct.state, "waiting");
  assert.equal(colonAct.label, "Approve");
  assert.equal(colonAct.detail, "Waiting on user");
  const stateClearAct = parseOsc7501("id=build:state=clear");
  assert.equal(stateClearAct.id, "build");
  assert.equal(stateClearAct.clear, true);
  const clearAct = parseOsc7501("id=build/test:clear");
  assert.equal(clearAct.id, "build/test");
  assert.equal(clearAct.clear, true);
  const semiAct1 = parseOsc7501("state=blocked;title=Approve;msg=Login");
  assert.equal(semiAct1.state, "waiting");
  assert.equal(semiAct1.label, "Approve");
  assert.equal(semiAct1.detail, "Login");
  const semiAct2 = parseOsc7501("state=waiting;detail=Review diff");
  assert.equal(semiAct2.state, "waiting");
  assert.equal(semiAct2.detail, "Review diff");

  // Authentic Rex 1.0.1 string progress_report states (S3-R5-P1-1)
  assert.equal(normalizeProgressState("remove"), 0);
  assert.equal(normalizeProgressState("set"), 1);
  assert.equal(normalizeProgressState("error"), 2);
  assert.equal(normalizeProgressState("indeterminate"), 3);
  assert.equal(normalizeProgressState("pause"), 4);
  assert.equal(normalizeProgressState(2), 2);
  assert.equal(normalizeProgressState("unknown"), 0);

  // Per-block multi-record ActivityTracker: full replacement (S3-R6-P3-2), notification dedupe (S3-R6-P3-4),
  // `state=clear` subtree removal (S3-R7-P2-2), causal startup merge, & 64-record preserved-live capacity (S4-R7-P2-02)
  const tracker = new ActivityTracker();
  let notifyCount = 0;
  tracker._notifyIfAllowed = () => { notifyCount++; };
  tracker.recordOsc7501("blk:1", { id: "", state: "waiting", label: "Agent", detail: "Approve" }, { isVisible: false });
  tracker.recordOsc7501("blk:1", { id: "", state: "waiting", label: "Agent", detail: "Approve" }, { isVisible: false });
  assert.equal(notifyCount, 1, "Identical repeated reports must not emit duplicate notifications!");
  tracker.recordOsc7501("blk:1", { id: "", state: "waiting", label: "", detail: "New prompt" }, { isVisible: false });
  assert.equal(tracker.getBlock("blk:1").label, "", "New report without title must replace old title cleanly!");
  assert.equal(notifyCount, 2);
  tracker.recordOsc7501("blk:1", { id: "build", state: "working", label: "Cargo", detail: "Compiling" });
  tracker.recordOsc7501("blk:1", { id: "build/test", state: "error", label: "Tests", detail: "Failed" });
  assert.equal(tracker.getBlock("blk:1").state, "error");
  // `id=build:state=clear` removes BOTH `build` AND `build/test` while preserving root `""` (waiting)!
  tracker.recordOsc7501("blk:1", stateClearAct);
  assert.equal(tracker.getBlock("blk:1").state, "waiting");
  assert.deepEqual([...tracker.getBlock("blk:1").records.keys()], [""]);
  // Root `state=clear` removes root and all children!
  tracker.recordOsc7501("blk:1", { id: "deploy", state: "working", label: "Deploy", detail: "Running" });
  tracker.recordOsc7501("blk:1", parseOsc7501("state=clear"));
  assert.equal(tracker.getBlock("blk:1").state, "idle");
  assert.deepEqual([...tracker.getBlock("blk:1").records.keys()], []);
  // Causal startup merge + 64-record snapshot capacity reservation (S4-R7-P2-02):
  tracker.recordOsc7501("blk:1", { id: "", state: "waiting", label: "Live", detail: "Blocked" });
  const snap64 = Array.from({ length: 64 }, (_, i) => ({ id: `job/${i}`, state: "working", label: "J", detail: "" }));
  tracker.syncBlockRecords("blk:1", snap64, { preserveIds: new Set(["", "removed-child"]) });
  assert.equal(tracker.getBlock("blk:1").state, "waiting", "64-record startup snapshot must never evict preserved live blocked root!");
  assert.equal(tracker.getBlock("blk:1").records.has(""), true);
  assert.equal(tracker.getBlock("blk:1").records.size, 64);
  // Subtree clear prefix exclusion during pending sync (S4-R8-P2-02 / S3-R8-P3-3):
  tracker.clearAll();
  tracker.syncBlockRecords(
    "blk:1",
    [
      { id: "", state: "waiting", label: "Root", detail: "Keep" },
      { id: "build", state: "working", label: "Build", detail: "" },
      { id: "build/test", state: "error", label: "Test", detail: "Stale child" },
    ],
    { preserveIds: new Set(["build"]), ignorePrefixes: new Set(["build"]) },
  );
  assert.deepEqual([...tracker.getBlock("blk:1").records.keys()], [""], "Cleared subtree descendants must not resurrect from delayed snapshot!");
  assert.equal(tracker.getBlock("blk:1").state, "waiting");
  // Root-wide `ignoreAll` prevents stale snapshot resurrection while keeping live post-clear updates:
  tracker.clearAll();
  tracker.recordOsc7501("blk:1", { id: "fresh", state: "working", label: "New", detail: "" });
  tracker.syncBlockRecords("blk:1", [{ id: "", state: "error", label: "Stale", detail: "" }], { ignoreAll: true });
  assert.deepEqual([...tracker.getBlock("blk:1").records.keys()], ["fresh"]);

  // AltGraph, Ctrl+2..8, and IME isComposing guards
  assert.equal(encodeKeyEvent({ key: "[", ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, getModifierState: (m) => m === "AltGraph" }), "[");
  assert.equal(encodeKeyEvent({ key: "2", ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }), "\x00");
  assert.equal(encodeKeyEvent({ key: "6", ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }), "\x1e");
  assert.equal(encodeKeyEvent({ key: "a", isComposing: true, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }), null);
});

test("Fuzzy scoring, Ghostty theme import, and keyboard shortcuts", () => {
  assert.ok(fuzzyScore("spri", "Split Pane Right") > fuzzyScore("spri", "Switch Palette Right Icon"));
  assert.equal(fuzzyScore("zzz", "Split Pane"), null);

  assert.ok(REX_THEMES.length >= 18);
  const imported = parseGhosttyTheme("background = #112233\nforeground = #ddeeff\npalette = 1=#ff0011\n", "Custom Theme");
  assert.equal(imported.bg, "#112233");
  assert.equal(imported.fg, "#ddeeff");
  assert.equal(imported.ansi[1], "#ff0011");

  assert.equal(matchShortcut({ ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, key: "P" }), "client.palette.toggle");
  assert.equal(matchShortcut({ ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, key: "X" }), "pane.copy_mode");
  assert.equal(formatChord("ctrl+shift+p"), "Ctrl+Shift+P");
  assert.equal(encodeKeyEvent({ key: "ArrowUp", ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }, { appCursor: true }), "\x1bOA");
});

test("WASM streaming resize memory bounds (narrow + widen), KMP wrapped search & O(1) bounded hyperlinks", async () => {
  // 1. Fresh instance: streaming narrow resize on continuous 5.5 MiB paragraph (160x24 -> 159x24)
  {
    const wasm = await loadRexRuneWasm(WASM_BYTES);
    const h = wasm.createTerminal(160, 24, 50_000);
    const chunk = new Uint8Array(65_536).fill(0x61);
    for (let i = 0; i < 88; i++) wasm.feed(h, chunk);
    wasm.resize(h, 159, 24);
    const memAfterMiB = wasm.memory.buffer.byteLength / (1024 * 1024);
    assert.ok(memAfterMiB < 140, `Narrow streaming resize exceeded ceiling: ${memAfterMiB.toFixed(1)} MiB`);
    wasm.freeTerminal(h);
  }

  // 2. Fresh instance: widening 99,999 short hard-wrapped lines (160x24 -> 320x24, R4-P1-01!)
  // Pre-trim drops excess older paragraphs BEFORE allocating wider rows so peak stays within 16M-cell ceiling (~256 MiB)!
  {
    const wasm = await loadRexRuneWasm(WASM_BYTES);
    const h = wasm.createTerminal(160, 24, 100_000);
    const batch = new TextEncoder().encode("x\r\n".repeat(1000));
    for (let i = 0; i < 100; i++) wasm.feed(h, batch);
    wasm.resize(h, 320, 24);
    const memAfterWidenMiB = wasm.memory.buffer.byteLength / (1024 * 1024);
    assert.ok(memAfterWidenMiB < 290, `Widening 100k short lines exceeded ceiling: ${memAfterWidenMiB.toFixed(1)} MiB`);
    wasm.freeTerminal(h);
  }

  // 2b. Fresh instances: ALL 4 adversarial mixed-content widening workloads stay within 16M-cell grid ceiling
  //     AND retain 100% of every row that fits the final geometry with ZERO premature history loss (S4-R7-P1-01 / S4-R7-P3-01)!
  {
    const te = new TextEncoder();
    const shortBatch = te.encode("x\r\n".repeat(1000));

    // Workload A: 49,999 short + 50,001 full wrapped rows (160 -> 320): 50,000 expected rows retained
    {
      const wasm = await loadRexRuneWasm(WASM_BYTES);
      const h = wasm.createTerminal(160, 24, 100_000);
      for (let i = 0; i < 49; i++) wasm.feed(h, shortBatch);
      wasm.feed(h, "x\r\n".repeat(999));
      const wrapChunk = new Uint8Array(160 * 500).fill(0x61);
      for (let i = 0; i < 100; i++) wasm.feed(h, wrapChunk);
      wasm.feed(h, "a".repeat(160));
      wasm.resize(h, 320, 24);
      const mem = wasm.memory.buffer.byteLength / (1024 * 1024);
      assert.ok(mem < 265, `Workload A (160->320) exceeded ceiling: ${mem.toFixed(1)} MiB`);
      assert.equal(wasm.scrollbackLen(h) + 24, 50_000, "Workload A must retain all 50,000 rows!");
      wasm.freeTerminal(h);
    }

    // Workload B: 33,332 short + 33,334 two-row paragraphs (160 -> 240): 66,666 expected rows retained
    {
      const wasm = await loadRexRuneWasm(WASM_BYTES);
      const h = wasm.createTerminal(160, 24, 100_000);
      for (let i = 0; i < 33; i++) wasm.feed(h, shortBatch);
      wasm.feed(h, "x\r\n".repeat(332));
      const row = "a".repeat(240);
      const batch = te.encode((row + "\r\n").repeat(250));
      for (let i = 0; i < 133; i++) wasm.feed(h, batch);
      wasm.feed(h, (row + "\r\n").repeat(83));
      wasm.feed(h, row);
      wasm.resize(h, 240, 24);
      const mem = wasm.memory.buffer.byteLength / (1024 * 1024);
      assert.ok(mem < 265, `Workload B (160->240) exceeded ceiling: ${mem.toFixed(1)} MiB`);
      assert.equal(wasm.scrollbackLen(h) + 24, 66_666, "Workload B must retain all 66,666 rows!");
      wasm.freeTerminal(h);
    }

    // Workload C: 41,420 short + 29,290 two-row paragraphs (160 -> 226): 70,710 expected rows retained
    {
      const wasm = await loadRexRuneWasm(WASM_BYTES);
      const h = wasm.createTerminal(160, 24, 100_000);
      for (let i = 0; i < 41; i++) wasm.feed(h, shortBatch);
      wasm.feed(h, "x\r\n".repeat(420));
      const row = "a".repeat(226);
      const batch = te.encode((row + "\r\n").repeat(290));
      for (let i = 0; i < 100; i++) wasm.feed(h, batch);
      wasm.feed(h, (row + "\r\n").repeat(289));
      wasm.feed(h, row);
      wasm.resize(h, 226, 24);
      const mem = wasm.memory.buffer.byteLength / (1024 * 1024);
      assert.ok(mem < 265, `Workload C (160->226) exceeded ceiling: ${mem.toFixed(1)} MiB`);
      assert.equal(wasm.scrollbackLen(h) + 24, 70_710, "Workload C must retain all 70,710 rows!");
      wasm.freeTerminal(h);
    }

    // Workload D: 25,000 numbered short + 25,000 3-row early-wrapped CJK paragraphs (160 -> 320):
    // ALL 50,000 rows AND searchable markers `line-00000!` through `line-24999!` MUST survive!
    {
      const wasm = await loadRexRuneWasm(WASM_BYTES);
      const h = wasm.createTerminal(160, 24, 100_000);
      for (let b = 0; b < 25; b++) {
        let s = "";
        for (let i = 0; i < 1000; i++) s += `line-${String(b * 1000 + i).padStart(5, "0")}!\r\n`;
        wasm.feed(h, s);
      }
      const cjkPara = "a".repeat(159) + "界" + "a".repeat(159);
      const cjkBatch = te.encode((cjkPara + "\r\n").repeat(250));
      for (let i = 0; i < 99; i++) wasm.feed(h, cjkBatch);
      wasm.feed(h, (cjkPara + "\r\n").repeat(249));
      wasm.feed(h, cjkPara);
      wasm.resize(h, 320, 24);
      const mem = wasm.memory.buffer.byteLength / (1024 * 1024);
      assert.ok(mem < 265, `Workload D CJK (160->320) exceeded ceiling: ${mem.toFixed(1)} MiB`);
      assert.equal(wasm.scrollbackLen(h) + 24, 50_000, "Workload D must retain all 50,000 rows!");
      assert.equal(wasm.search(h, "line-00000!", true), 1, "Oldest short line line-00000! must survive!");
      assert.equal(wasm.search(h, "line-12500!", true), 1, "Mid short line line-12500! must survive!");
      assert.equal(wasm.search(h, "line-24999!", true), 1, "Last short line line-24999! must survive!");
      assert.equal(wasm.search(h, "界", true), 25_000, "All 25,000 CJK paragraphs must survive!");
      wasm.freeTerminal(h);
    }
  }

  // 3. Fresh instance (R4-P2-06!): 1,000,000-char wrapped search memory bound + KMP O(N) 1,024-char near-match speed (R4-P2-05)!
  {
    const wasm = await loadRexRuneWasm(WASM_BYTES);
    const h = wasm.createTerminal(100, 24, 20_000);
    const big = new Uint8Array(50_000).fill(0x78); // 'x'
    for (let i = 0; i < 20; i++) wasm.feed(h, big);
    const memBefore = wasm.memory.buffer.byteLength;
    const hitCount = wasm.search(h, "x", false);
    const memDeltaMiB = (wasm.memory.buffer.byteLength - memBefore) / (1024 * 1024);
    assert.equal(hitCount, 50_000);
    assert.equal(wasm.searchTruncated(h), true);
    assert.ok(memDeltaMiB < 12, `Bounded wrapped search allocated too much memory: +${memDeltaMiB.toFixed(2)} MiB`);

    const tKmp0 = performance.now();
    const nearHits = wasm.search(h, "x".repeat(1023) + "y", false);
    const kmpMs = performance.now() - tKmp0;
    assert.equal(nearHits, 0);
    assert.ok(kmpMs < 120, `KMP wrapped search must stay linear O(N), took ${kmpMs.toFixed(1)}ms`);
    wasm.freeTerminal(h);
  }

  // 3b. Fresh instance: exact 49,999 short wrapped paragraphs x 16,384-char query MUST reuse KMP LPS once (S4-R5-P2-03 / S4-R6-P3-02!)
  {
    const wasm = await loadRexRuneWasm(WASM_BYTES);
    const h = wasm.createTerminal(4, 24, 100_000);
    const batch = new TextEncoder().encode("abcde\r\n".repeat(1000)); // 5 chars @ 4 cols = 2 wrapped rows per paragraph
    for (let i = 0; i < 49; i++) wasm.feed(h, batch);
    wasm.feed(h, "abcde\r\n".repeat(999));
    const t0 = performance.now();
    const hits = wasm.search(h, "a".repeat(16383) + "b", false);
    const elapsedMs = performance.now() - t0;
    assert.equal(hits, 0);
    assert.ok(elapsedMs < 150, `Multi-paragraph KMP LPS reuse regressed: took ${elapsedMs.toFixed(1)}ms`);
    wasm.freeTerminal(h);
  }

  // 3c. Fresh instance: exact continuation-row prompt mark boundaries (4 -> 8 cols: rows 0 & 2 -> dest rows 0 & 1) + CAN (0x18) OSC abort!
  {
    const wasm = await loadRexRuneWasm(WASM_BYTES);
    const h = wasm.createTerminal(4, 2, 20);
    wasm.feed(h, "\x1b]133;A\x07abcdefghi\x1b]133;A\x07jkl\r\nline2\r\nline3\r\nend");
    wasm.resize(h, 8, 2);
    assert.equal(wasm.jumpPrompt(h, true), 1);
    assert.equal(wasm.jumpPrompt(h, true), 0);
    assert.equal(wasm.jumpPrompt(h, true), -1);
    wasm.reset(h);
    wasm.feed(h, "\x1b]0;truncated");
    wasm.feed(h, new Uint8Array([0x18]));
    wasm.feed(h, "live");
    wasm.setSelection(h, 0, 0, 0, 3, 0);
    assert.equal(wasm.selectedText(h), "live");
    assert.deepEqual(wasm.drainEvents(h), []);
    wasm.freeTerminal(h);
  }

  // 4. Fresh instance: O(1) OSC 8 hyperlink eviction + strict 2 MiB URI byte budget (Seat 3 P2-2)
  {
    const wasm = await loadRexRuneWasm(WASM_BYTES);
    const h = wasm.createTerminal(20, 4, 20);
    wasm.feed(h, "\x1b]8;;https://first.example\x07A\x1b7\x1b]8;;\x07");
    wasm.prepareRender(h);
    assert.equal(wasm.hyperlinkAt(h, 0, 0), "https://first.example");
    const t0 = performance.now();
    for (let i = 1; i <= 4096; i++) {
      wasm.feed(h, `\x1b]8;;https://example.org/${i}\x07\x1b]8;;\x07`);
    }
    const evictMs = performance.now() - t0;
    assert.equal(wasm.hyperlinkAt(h, 0, 0), null, "Evicted hyperlink must return null BEFORE prepareRender!");
    wasm.feed(h, "\x1b8B");
    assert.equal(wasm.hyperlinkAt(h, 0, 1), null, "Saved cursor with evicted hyperlink must not resolve to replacement URL!");
    assert.ok(evictMs < 2000, `4096 hyperlink intern/evict should be fast O(1), took ${evictMs.toFixed(1)}ms`);

    // 4,096 adversarial 2,000-byte URLs MUST stay strictly bounded under 2 MiB URI budget (was 189.5 MiB!)
    const pad = "a".repeat(1950);
    for (let i = 0; i < 4096; i++) {
      wasm.feed(h, `\x1b]8;;https://example.org/${i}/${pad}\x07\x1b]8;;\x07`);
    }
    const linkMemMiB = wasm.memory.buffer.byteLength / (1024 * 1024);
    assert.ok(linkMemMiB < 16, `Hyperlink URI table exceeded bounded memory ceiling: ${linkMemMiB.toFixed(1)} MiB`);
    wasm.freeTerminal(h);
  }
});

test("WASM Copy Mode reports pending counts and prefixes until consumed or cancelled", async () => {
  const wasm = await loadRexRuneWasm(WASM_BYTES);
  const h = wasm.createTerminal(80, 24, 100);
  try {
    wasm.enterCopyMode(h);
    for (const [key, expected] of [["2", "2"], ["y", "2y"], ["Escape", ""], ["g", "g"], ["g", ""]]) {
      wasm.copyModeKey(h, key);
      assert.equal(wasm.copyModePending(h), expected);
    }
  } finally {
    wasm.freeTerminal(h);
  }
});
