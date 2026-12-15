// Decoupled Rex Transport Adapters aligned 100% with Superlogical Rex 1.0.1 (API Revision 31).
//
// Transport contract:
//   - setHandlers({ onState, onReady, onEvent, onBlockLifecycle, onOutput, onError })
//   - fork() -> independent transport for another workspace slot (optional)
//   - listTargets() -> Promise<Array<{ id, label, available }>>
//   - connect(targetId)
//   - disconnect()
//   - rpc(method, payload, timeoutMs?) -> Promise<any>
//   - subscribe(sessionId, blockIds, subGens?)
//   - resync(sessionId, blockId, subGen?)
//   - sendInput(blockId, input) -> boolean

import {
  CLOSE_REAUTH_REQUIRED,
  decodeBinaryFrame,
  encodeInputFrame,
} from "./protocol.js";
import { clampSplitRatio, getSessionId, getWindowId } from "./rex-schema.js";

// Tailscale reports personal exit nodes too. Exclude only its exact relay tag.
export function filterTargets(targets) {
  return Array.isArray(targets) ? targets.filter(target => target?.id &&
    ![target.Tags, target.tags].some(tags => Array.isArray(tags) && tags.includes("tag:mullvad-exit-node"))) : [];
}

/**
 * Resolves a gateway WebSocket base URL (relative path, http(s)://, or ws(s)://)
 * against `baseHref` and sets `?target=<targetId>` without ever double-prefixing origins.
 */
export function resolveGatewayWsUrl(wsBaseUrl, targetId, baseHref = window.location.href) {
  const url = new URL(String(wsBaseUrl), baseHref);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`Unsupported WebSocket URL scheme: ${url.protocol}`);
  }
  url.searchParams.set("target", String(targetId));
  return url.href;
}

/**
 * Unwraps BOTH direct Superlogical Rex 1.0.1 rev-31 frames AND WebSocket gateway
 * `{ type: "rex.event", seq, payload: <rex_event> }` wrappers into a single normalized
 * `{ name, payload }` pair:
 * - Preserves `session_id` and `block_id` across nested `session_event` / `block_event` envelopes
 * - Reads real Rex 1.0.1 `block_event` payloads (`{ block_id, creator_name, name, payload }`)
 *   both top-level and nested inside `session_event`, surfacing semantic terminal events
 *   (`program_status_changed`, `program_status_removed`, `title_changed`, `bell`,
 *   `progress_report`, `ports_changed`) without firing `session.view` RPC storms
 * - Keeps `session_id: null` when genuinely absent (never guessing activeSessionId!)
 */
export function unwrapRexEventFrame(msg) {
  if (!msg || typeof msg !== "object") return { name: "", payload: {} };
  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const unwrapBody = (node) => (isObj(node?.payload) ? { ...node.payload, ...node } : (isObj(node) ? { ...node } : {}));

  // Step 1: Peel outer gateway `{ type: "rex.event" | "event", payload: ... }` wrapper.
  let cur = msg;
  if ((cur.type === "rex.event" || cur.type === "event") && isObj(cur.payload)) {
    cur = cur.payload;
  }

  let sessionId = cur.session_id || cur.payload?.session_id || msg.session_id || null;
  let blockId = cur.block_id || cur.payload?.block_id || msg.block_id || null;

  // Step 2: Peel `session_event` envelope (`{ type: "session_event", payload?: { session_id, event } }`).
  if (cur.type === "session_event" || cur.type === "session.event") {
    const body = unwrapBody(cur);
    if (body.session_id) sessionId = body.session_id;
    if (body.block_id) blockId = body.block_id;
    if (isObj(body.event)) {
      cur = body.event;
      if (cur.session_id || cur.payload?.session_id) sessionId = cur.session_id || cur.payload.session_id;
      if (cur.block_id || cur.payload?.block_id) blockId = cur.block_id || cur.payload.block_id;
    }
  }

  // Step 3: Peel `block_event` envelope:
  // Real Rex 1.0.1 rev-31 sends `{ type: "block_event", payload: { block_id, creator_name, name, payload } }`.
  // Also tolerate legacy `{ event: { type, payload } }` adapters cleanly.
  if (cur.type === "block_event" || cur.type === "block.event") {
    const rawBody = isObj(cur.payload) ? cur.payload : cur;
    if (rawBody.session_id) sessionId = rawBody.session_id;
    if (rawBody.block_id) blockId = rawBody.block_id;
    const innerEv = isObj(rawBody.event) ? rawBody.event : null;
    const innerName = typeof rawBody.name === "string" && rawBody.name
      ? rawBody.name
      : (innerEv?.type || (typeof rawBody.event === "string" ? rawBody.event : ""));
    const innerPayload = typeof rawBody.name === "string" && rawBody.name
      ? (isObj(rawBody.payload) ? rawBody.payload : {})
      : unwrapBody(innerEv || rawBody);
    const surfaced = new Set([
      "program_status_changed",
      "program_status_removed",
      "program.status",
      "program_status",
      "ports_changed",
      "title_changed",
      "bell",
      "progress_report",
    ]);
    if (surfaced.has(innerName)) {
      return {
        name: innerName,
        payload: {
          ...innerPayload,
          session_id: innerPayload.session_id || sessionId || null,
          block_id: innerPayload.block_id || blockId || null,
        },
      };
    }
    return {
      name: "block_event",
      payload: {
        ...rawBody,
        session_id: sessionId || null,
        block_id: blockId || null,
      },
    };
  }

  const flat = unwrapBody(cur);
  const name = cur.type || (typeof flat.event === "string" ? flat.event : "") || msg.event || msg.method || "";
  return {
    name,
    payload: {
      ...flat,
      session_id: flat.session_id || sessionId || null,
      ...(blockId && !flat.block_id ? { block_id: blockId } : {}),
    },
  };
}

/**
 * GatewayRexTransport connects to any authenticated HTTP + WebSocket Rex gateway.
 * Callers must pass explicit `targetsUrl` and `wsBaseUrl` endpoints.
 */
export class GatewayRexTransport {
  constructor({ targetsUrl, wsBaseUrl, allowChoices = false } = {}) {
    if (!targetsUrl || !wsBaseUrl) {
      throw new Error("GatewayRexTransport requires explicit targetsUrl and wsBaseUrl");
    }
    this.allowChoices = allowChoices === true;
    this.targetsUrl = targetsUrl;
    this.wsBaseUrl = wsBaseUrl;
    this.ws = null;
    this.connectSeq = 0;
    this.rpcSeq = 1;
    this.pending = new Map();
    this.handlers = {
      onState: () => {},
      onReady: () => {},
      onEvent: () => {},
      onBlockLifecycle: () => {},
      onOutput: () => {},
      onError: () => {},
      shouldReauthProbe: null,
    };
  }

  setHandlers(handlers) {
    this.handlers = { ...this.handlers, ...handlers };
  }

  fork() {
    return new GatewayRexTransport({ targetsUrl: this.targetsUrl, wsBaseUrl: this.wsBaseUrl, allowChoices: this.allowChoices });
  }

  // Optional gateway extension. Only accept top-level messages from the
  // authenticated gateway, never Rex events or terminal escape sequences.
  async _requestChoice(ws, { id, title, choices }) {
    const token = value => typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,96}$/.test(value);
    const label = text => typeof text === "string" && text.length <= 256 && text.trim();
    if (!token(id) || !label(title) || !Array.isArray(choices) || !choices.length || choices.length > 100 ||
        !choices.every(item => token(item?.id) && label(item.label)) ||
        new Set(choices.map(item => item.id)).size !== choices.length) return;
    let result = null;
    try {
      const answer = await this.handlers.onChoice?.(title, choices);
      if (choices.some(item => item.id === answer)) result = answer;
    } catch { /* cancellation */ }
    if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: "choice.result", id, result })); } catch { /* connection closed */ }
    }
  }

  async listTargets() {
    const resp = await fetch(this.targetsUrl, { credentials: "same-origin", cache: "no-store" });
    if (resp.status === 401 || resp.status === 403) {
      const err = new Error("Sign in required");
      err.code = "auth_expired";
      throw err;
    }
    if (!resp.ok) {
      throw new Error(`Targets request failed (${resp.status})`);
    }
    const data = await resp.json();
    return filterTargets(data?.targets);
  }

  /**
   * Probes `targetsUrl` to distinguish a scheduled gateway lifetime refresh (4401 with a still-valid
   * session cookie) from a genuinely expired login (HTTP 401/403).
   */
  async probeAuth() {
    try {
      const resp = await fetch(this.targetsUrl, { credentials: "same-origin", cache: "no-store" });
      if (resp.status === 401 || resp.status === 403) return "expired";
      if (resp.ok) return "ok";
      return "transient";
    } catch {
      return "transient";
    }
  }

  connect(targetId) {
    this.disconnect();
    const seq = ++this.connectSeq;
    this.handlers.onState("connecting");
    const url = resolveGatewayWsUrl(this.wsBaseUrl, targetId);

    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.addEventListener("message", (ev) => {
      if (this.ws !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        const frame = decodeBinaryFrame(new Uint8Array(ev.data));
        if (frame) this.handlers.onOutput(frame.blockId, frame.data);
        return;
      }
      if (typeof ev.data !== "string") return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }

      if (!msg || typeof msg !== "object") return;
      if (msg.type === "choice.request" && this.allowChoices) {
        void this._requestChoice(ws, msg);
      } else if (msg.type === "ready") {
        this.handlers.onState("connected");
        this.handlers.onReady({
          client_id: msg.server?.client_id || msg.server?.client?.id || msg.client_id || null,
          api_revision: msg.server?.api_revision ?? msg.api_revision ?? null,
          server_version: msg.server?.rex_version || msg.server_version || "",
          gatewayManagedHydration: true,
        });
      } else if (msg.type === "rpc_result") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) {
          entry.resolve(msg.payload !== undefined ? msg.payload : msg.result);
        } else {
          const err = new Error(msg.error?.message || msg.error?.code || "RPC error");
          if (msg.error?.code) err.code = msg.error.code;
          if (msg.error?.unconfirmed) err.unconfirmed = true;
          entry.reject(err);
        }
      } else if (
        msg.type === "session_event" ||
        msg.type === "block_event" ||
        msg.type === "rex.event" ||
        msg.type === "event" ||
        msg.type === "session_destroyed" ||
        msg.type === "session_created" ||
        msg.type === "session_label_changed" ||
        msg.type === "session_moved" ||
        msg.type === "session_view_changed"
      ) {
        const { name, payload } = unwrapRexEventFrame(msg);
        if (name) this.handlers.onEvent(name, payload);
      } else if (
        msg.type === "block.hydrating" ||
        msg.type === "block.geometry" ||
        msg.type === "block.hydrated" ||
        msg.type === "block.resynced" ||
        msg.type === "block.apc" ||
        msg.type === "block.write_error" ||
        msg.type === "block.stream_error" ||
        msg.type === "block.stream_closed"
      ) {
        this.handlers.onBlockLifecycle(msg);
      } else if (msg.type === "error") {
        this.handlers.onError(msg);
      } else if (msg.type === "ping") {
        try { ws.send(JSON.stringify({ type: "pong" })); } catch {}
      }
    });

    ws.addEventListener("close", (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this._rejectAll("WebSocket closed");
      if (ev.code === CLOSE_REAUTH_REQUIRED) {
        // Check client inactivity policy BEFORE probing targetsUrl so abandoned tabs neither
        // reconnect indefinitely nor silently renew session cookies!
        if (typeof this.handlers.shouldReauthProbe === "function" && !this.handlers.shouldReauthProbe()) {
          this.handlers.onState("idle_disconnected", "Paused after inactivity");
          return;
        }
        // Gateways periodically close long-lived sockets with 4401 to re-verify session cookies:
        // probe targetsUrl first and silently reconnect when still authenticated!
        this.handlers.onState("reconnecting", "Refreshing session…", { deferReconnect: true });
        this.probeAuth().then((status) => {
          if (this.connectSeq !== seq) return;
          if (status === "expired") {
            this.handlers.onState("auth_expired", "Sign in required");
          } else if (status === "ok") {
            this.handlers.onState("reconnecting", "Refreshing session…", { immediate: true });
          } else {
            this.handlers.onState("reconnecting", "Session check failed — retrying…");
          }
        });
      } else if (ev.code === 1000 && ev.reason === "idle_timeout") {
        // Do not auto-reconnect abandoned tabs after server inactivity timeout.
        this.handlers.onState("idle_disconnected", "Disconnected after inactivity");
      } else if (ev.code === 1000) {
        this.handlers.onState("disconnected", ev.reason || "Disconnected");
      } else {
        this.handlers.onState("reconnecting", ev.reason || `closed (${ev.code})`);
      }
    });

    ws.addEventListener("error", () => {
      if (this.ws !== ws) return;
      this.handlers.onState("error", "WebSocket transport error");
    });
  }

  disconnect() {
    this.connectSeq++;
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try { old.close(1000, "client disconnect"); } catch {}
    }
    this._rejectAll("Disconnected");
  }

  _rejectAll(reason) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      const err = new Error(reason);
      err.code = "transport_closed";
      entry.reject(err);
    }
    this.pending.clear();
  }

  rpc(method, payload = {}, timeoutMs = 15_000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      const err = new Error("Not connected");
      err.code = "not_connected";
      return Promise.reject(err);
    }
    const id = `r${this.rpcSeq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const err = new Error(`RPC timeout: ${method}`);
        err.code = "timeout";
        err.unconfirmed = true;
        reject(err);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ type: "rpc", id, method, payload }));
      } catch (sendErr) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(sendErr);
      }
    });
  }

  subscribe(sessionId, blockIds, subGens = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify({
        type: "subscribe",
        session_id: sessionId || "",
        blocks: [...blockIds],
        sub_gens: subGens,
      }));
    } catch {}
  }

  resync(sessionId, blockId, subGen = 1) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify({
        type: "resync",
        session_id: sessionId || "",
        block_id: blockId,
        sub_gen: subGen,
      }));
    } catch {}
  }

  sendInput(blockId, input) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const frame = encodeInputFrame(blockId, input);
    if (!frame) return false;
    try {
      this.ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Strict Rex 1.0.1 API Revision 31 Mock Transport for standalone demos and tests.
 * Validates exact rev-31 request field names and rejects unknown methods or invalid payloads.
 */
export class MockRexTransport {
  constructor() {
    this.handlers = {
      onState: () => {},
      onReady: () => {},
      onEvent: () => {},
      onBlockLifecycle: () => {},
      onOutput: () => {},
      onError: () => {},
      shouldReauthProbe: null,
    };
    this.clientId = "client:mock-1";
    // Start generated ID sequence above seeded 1..3 so new sessions/windows/blocks NEVER collide!
    this.seq = 100;
    this.rev = 1;
    this.undoStack = [];
    this.targets = [
      { id: "workstation", label: "Workstation (Mock Rex 1.0.1)", available: true },
      { id: "builder-01", label: "Builder Node 01", available: true },
    ];
    this.sessionsByTarget = new Map();
    this._seedTarget("workstation");
    this._seedTarget("builder-01");
    this.activeTarget = "workstation";
    this.connectSeq = 0;
    this.subscribed = new Set();
    this.enc = new TextEncoder();
  }

  _makeBlock(bid, label, process = "bash", pwd = "/workspace/rex-rune-web-client") {
    return {
      block_id: bid,
      flavor: "com.superlogical.terminal.shell",
      label,
      owner: this.clientId,
      pwd,
      process,
    };
  }

  _makeWindow(wid, label, block) {
    return {
      window_id: wid,
      label,
      focused_block_id: block.block_id,
      zoomed_block_id: null,
      layers: [
        {
          layer_id: `layer:${wid}:tiled`,
          kind: "tiled",
          state: "normal",
          layout: { block_id: block.block_id },
          blocks: [block],
        },
      ],
    };
  }

  _seedTarget(targetId) {
    const b1 = this._makeBlock(`block:${targetId}-1`, "bash", "bash");
    const b2 = this._makeBlock(`block:${targetId}-2`, "cargo", "cargo");
    const b3 = this._makeBlock(`block:${targetId}-3`, "htop", "htop", "/var/log");
    const sessions = [
      {
        session_id: `session:${targetId}-1`,
        label: targetId === "workstation" ? "workspace" : "ci-fleet",
        revision: 1,
        active_window_id: `window:${targetId}-1`,
        windows: [
          this._makeWindow(`window:${targetId}-1`, "shell", b1),
          this._makeWindow(`window:${targetId}-2`, "builds", b2),
        ],
      },
      {
        session_id: `session:${targetId}-2`,
        label: "monitoring",
        revision: 1,
        active_window_id: `window:${targetId}-3`,
        windows: [
          this._makeWindow(`window:${targetId}-3`, "metrics", b3),
        ],
      },
    ];
    this.sessionsByTarget.set(targetId, sessions);
  }

  setHandlers(handlers) {
    this.handlers = { ...this.handlers, ...handlers };
  }

  fork() {
    const peer = new MockRexTransport();
    peer.targets = this.targets;
    return peer;
  }

  async listTargets() {
    return this.targets.map((t) => ({ ...t }));
  }

  connect(targetId) {
    const seq = ++this.connectSeq;
    this.undoStack = [];
    this.activeTarget = targetId || "workstation";
    this.subscribed.clear();
    this.handlers.onState("connecting");
    queueMicrotask(() => {
      if (seq !== this.connectSeq) return;
      this.handlers.onState("connected");
      this.handlers.onReady({
        client_id: this.clientId,
        api_revision: 31,
        server_version: "1.0.1-mock",
        gatewayManagedHydration: false,
      });
    });
  }

  disconnect() {
    this.connectSeq++;
    this.subscribed.clear();
  }

  _sessions() {
    return this.sessionsByTarget.get(this.activeTarget) || [];
  }

  _emit(blockId, text) {
    this.handlers.onOutput(blockId, this.enc.encode(text));
  }

  subscribe(_sessionId, blockIds) {
    for (const id of blockIds) {
      if (!this.subscribed.has(id)) {
        const seq = this.connectSeq;
        this.subscribed.add(id);
        queueMicrotask(() => {
          if (seq !== this.connectSeq || !this.subscribed.has(id)) return;
          this._emit(
            id,
            `\x1b]133;A\x07\x1b[1;38;2;88;166;255mrex-rune-web\x1b[0m \x1b[32m[${id}]\x1b[0m \x1b[90m~/projects/rex-rune-web-client\x1b[0m\r\n$ `,
          );
        });
      }
    }
  }

  resync(_sessionId, blockId) {
    this.subscribed.delete(blockId);
    this.subscribe("", [blockId]);
  }

  sendInput(blockId, input) {
    const str = typeof input === "string" ? input : new TextDecoder().decode(input);
    if (str === "\r") {
      this._emit(blockId, "\r\n\x1b]133;A\x07$ ");
    } else if (str === "\x7f") {
      this._emit(blockId, "\b \b");
    } else {
      this._emit(blockId, str);
    }
    return true;
  }

  _rpcError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
  }

  _findBlockInSession(sess, blockId) {
    for (const w of sess.windows) {
      for (const l of w.layers) {
        const blk = l.blocks.find((b) => b.block_id === blockId);
        if (blk) return { win: w, layer: l, block: blk };
      }
    }
    return null;
  }

  _replaceLeaf(node, targetId, replacement) {
    if (!node) return node;
    if (node.block_id === targetId) return replacement;
    if (node.split) {
      return {
        split: {
          ...node.split,
          before: this._replaceLeaf(node.split.before, targetId, replacement),
          after: this._replaceLeaf(node.split.after, targetId, replacement),
        },
      };
    }
    return node;
  }

  _removeLeaf(node, targetId) {
    if (!node) return null;
    if (node.block_id === targetId) return null;
    if (node.split) {
      const b = this._removeLeaf(node.split.before, targetId);
      const a = this._removeLeaf(node.split.after, targetId);
      if (!b) return a;
      if (!a) return b;
      return { split: { ...node.split, before: b, after: a } };
    }
    return node;
  }

  _updateSplitRatio(node, direction, beforeId, afterId, ratio) {
    if (!node || !node.split) return false;
    const sp = node.split;
    if (sp.direction === direction) {
      const hasBefore = JSON.stringify(sp.before).includes(beforeId);
      const hasAfter = JSON.stringify(sp.after).includes(afterId);
      if (hasBefore && hasAfter) {
        sp.ratio = clampSplitRatio(ratio);
        return true;
      }
    }
    return (
      this._updateSplitRatio(sp.before, direction, beforeId, afterId, ratio) ||
      this._updateSplitRatio(sp.after, direction, beforeId, afterId, ratio)
    );
  }

  async rpc(method, payload = {}) {
    const sessions = this._sessions();
    const findSess = (sid) => sessions.find((s) => getSessionId(s) === sid);

    switch (method) {
      case "server.version":
        return {
          rex_version: "1.0.1-mock",
          api_revision: 31,
          api_min_revision: 0,
          platform: "wasm32_browser",
          dirty: false,
        };
      case "session.list":
        return {
          sessions: sessions.map((s) => ({
            session_id: s.session_id,
            label: s.label,
            window_count: s.windows.length,
          })),
        };
      case "session.attach_all":
        if (!["session", "all"].includes(payload.event_scope)) {
          throw this._rpcError("bad_request", "event_scope must be 'session' or 'all'");
        }
        return {
          sessions: sessions.map((s) => ({
            session_id: s.session_id,
            label: s.label,
          })),
        };
      case "session.attach": {
        if (!payload.session_id) throw this._rpcError("bad_request", "session_id required");
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        return { client_id: "client:mock-1", view: structuredClone(s) };
      }
      case "session.view": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        return structuredClone(s);
      }
      case "session.create": {
        const sid = `session:${this.activeTarget}-${++this.seq}`;
        const wid = `window:${this.activeTarget}-${++this.seq}`;
        const bid = `block:${this.activeTarget}-${++this.seq}`;
        const firstWinLabel = payload.initial_windows?.[0]?.window_label || "shell";
        const sess = {
          session_id: sid,
          label: payload.label || `session-${this.seq}`,
          revision: ++this.rev,
          active_window_id: wid,
          windows: [this._makeWindow(wid, firstWinLabel, this._makeBlock(bid, "shell"))],
        };
        sessions.push(sess);
        return { session_id: sid };
      }
      case "session.destroy": {
        const idx = sessions.findIndex((s) => s.session_id === payload.session_id);
        if (idx < 0) throw this._rpcError("session_not_found", "session not found");
        const [removed] = sessions.splice(idx, 1);
        if (payload.undoable || payload.undoable_for_secs) this.undoStack.push({ until: Date.now() + (payload.undoable_for_secs || 60) * 1000, kind: "session", data: removed, idx });
        return {};
      }
      case "session.set_label": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        s.label = String(payload.label ?? "");
        s.revision = ++this.rev;
        return { revision: s.revision };
      }
      case "session.move": {
        const idx = sessions.findIndex((s) => s.session_id === payload.session_id);
        if (idx < 0) throw this._rpcError("session_not_found", "session not found");
        if (payload.before_session_id === payload.session_id) {
          throw this._rpcError("bad_request", "before_session_id cannot match session_id");
        }
        const [item] = sessions.splice(idx, 1);
        if (payload.before_session_id) {
          const targetIdx = sessions.findIndex((s) => s.session_id === payload.before_session_id);
          if (targetIdx < 0) {
            sessions.splice(idx, 0, item);
            throw this._rpcError("session_not_found", "before_session_id not found");
          }
          sessions.splice(targetIdx, 0, item);
        } else {
          sessions.push(item);
        }
        return {};
      }
      case "session.new_window": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        const wid = `window:${this.activeTarget}-${++this.seq}`;
        const bid = `block:${this.activeTarget}-${++this.seq}`;
        const win = this._makeWindow(wid, payload.window_label || `tab-${s.windows.length + 1}`, this._makeBlock(bid, "shell"));
        s.windows.push(win);
        if (payload.focus !== false) s.active_window_id = wid;
        s.revision = ++this.rev;
        return { window_id: wid, block_ids: [bid], revision: s.revision };
      }
      case "session.close_window": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        const idx = s.windows.findIndex((w) => getWindowId(w) === payload.window_id);
        if (idx < 0) throw this._rpcError("not_found", "window not found");
        const [removed] = s.windows.splice(idx, 1);
        if (payload.undoable || payload.undoable_for_secs) this.undoStack.push({ until: Date.now() + (payload.undoable_for_secs || 60) * 1000, kind: "window", sessionId: s.session_id, data: removed, idx });
        if (s.active_window_id === payload.window_id) {
          s.active_window_id = s.windows[Math.min(idx, s.windows.length - 1)]?.window_id || null;
        }
        s.revision = ++this.rev;
        return { revision: s.revision };
      }
      case "session.focus_window": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        s.active_window_id = payload.window_id;
        s.revision = ++this.rev;
        return { revision: s.revision };
      }
      case "session.set_window_label": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        const w = s.windows.find((win) => win.window_id === payload.window_id);
        if (!w) throw this._rpcError("not_found", "window not found");
        w.label = String(payload.label ?? "");
        s.revision = ++this.rev;
        return { revision: s.revision };
      }
      case "session.move_window": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        const idx = s.windows.findIndex((w) => w.window_id === payload.window_id);
        if (idx < 0) throw this._rpcError("not_found", "window not found");
        if (payload.before_window_id === payload.window_id) {
          throw this._rpcError("bad_request", "before_window_id equals window_id");
        }
        const [win] = s.windows.splice(idx, 1);
        if (payload.before_window_id) {
          const ti = s.windows.findIndex((w) => w.window_id === payload.before_window_id);
          if (ti < 0) {
            s.windows.splice(idx, 0, win);
            throw this._rpcError("not_found", "before_window_id not found");
          }
          s.windows.splice(ti, 0, win);
        } else {
          s.windows.push(win);
        }
        s.revision = ++this.rev;
        return { revision: s.revision };
      }
      case "session.transfer_window": {
        const src = findSess(payload.session_id);
        const dst = findSess(payload.to_session_id);
        if (!src || !dst) throw this._rpcError("session_not_found", "session not found");
        if (src === dst) throw this._rpcError("bad_request", "to_session_id equals session_id");
        const idx = src.windows.findIndex((w) => w.window_id === payload.window_id);
        if (idx < 0) throw this._rpcError("not_found", "window not found");
        const [win] = src.windows.splice(idx, 1);
        dst.windows.push(win);
        if (payload.focus) dst.active_window_id = win.window_id;
        if (src.active_window_id === win.window_id) src.active_window_id = src.windows[0]?.window_id || null;
        src.revision = ++this.rev;
        dst.revision = ++this.rev;
        return { revision: src.revision, to_revision: dst.revision };
      }
      case "session.new_split": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        if (!payload.anchor_id || !["horizontal", "vertical"].includes(payload.direction) || !["before", "after"].includes(payload.side)) {
          throw this._rpcError("bad_request", "session.new_split requires anchor_id, direction, side");
        }
        const found = this._findBlockInSession(s, payload.anchor_id);
        if (!found) throw this._rpcError("not_found", "anchor block not found");
        const bid = `block:${this.activeTarget}-${++this.seq}`;
        const blk = this._makeBlock(bid, "shell");
        found.layer.blocks.push(blk);
        const beforeNode = payload.side === "before" ? { block_id: bid } : { block_id: payload.anchor_id };
        const afterNode = payload.side === "before" ? { block_id: payload.anchor_id } : { block_id: bid };
        found.layer.layout = this._replaceLeaf(found.layer.layout, payload.anchor_id, {
          split: { direction: payload.direction, ratio: 0.5, before: beforeNode, after: afterNode },
        });
        if (payload.focus !== false) found.win.focused_block_id = bid;
        s.revision = ++this.rev;
        return { block_ids: [bid], revision: s.revision };
      }
      case "session.resize_pane": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        const ratio = Number(payload.ratio);
        if (
          !payload.before_block_id ||
          !payload.after_block_id ||
          !["horizontal", "vertical"].includes(payload.direction) ||
          !Number.isFinite(ratio) ||
          ratio <= 0 ||
          ratio >= 1
        ) {
          throw this._rpcError("bad_request", "resize_pane requires direction, before_block_id, after_block_id, and ratio in (0, 1)");
        }
        for (const w of s.windows) {
          for (const l of w.layers) {
            if (this._updateSplitRatio(l.layout, payload.direction, payload.before_block_id, payload.after_block_id, ratio)) {
              s.revision = ++this.rev;
              return { revision: s.revision };
            }
          }
        }
        throw this._rpcError("not_found", "matching split anchors not found");
      }
      case "session.focus_block": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        const found = this._findBlockInSession(s, payload.block_id);
        if (!found) throw this._rpcError("not_found", "block not found");
        found.win.focused_block_id = payload.block_id;
        s.revision = ++this.rev;
        return { revision: s.revision };
      }
      case "session.set_block_label": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        const found = this._findBlockInSession(s, payload.block_id);
        if (!found) throw this._rpcError("not_found", "block not found");
        found.block.label = String(payload.label ?? "");
        s.revision = ++this.rev;
        return { revision: s.revision };
      }
      case "session.zoom_block": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        const found = this._findBlockInSession(s, payload.block_id);
        if (!found) throw this._rpcError("not_found", "block not found");
        found.win.zoomed_block_id = payload.zoom ? payload.block_id : null;
        s.revision = ++this.rev;
        return { revision: s.revision };
      }
      case "session.swap_blocks": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        if (!payload.block_id || !payload.other_block_id || payload.block_id === payload.other_block_id) {
          throw this._rpcError("bad_request", "swap_blocks requires two distinct block_ids");
        }
        const a = this._findBlockInSession(s, payload.block_id);
        const b = this._findBlockInSession(s, payload.other_block_id);
        if (!a || !b) throw this._rpcError("not_found", "block not found");
        // Swap positions in the layout tree using a temp sentinel.
        const sentinel = "__swap_tmp__";
        a.layer.layout = this._replaceLeaf(a.layer.layout, payload.block_id, { block_id: sentinel });
        b.layer.layout = this._replaceLeaf(b.layer.layout, payload.other_block_id, { block_id: payload.block_id });
        a.layer.layout = this._replaceLeaf(a.layer.layout, sentinel, { block_id: payload.other_block_id });
        s.revision = ++this.rev;
        return { revision: s.revision };
      }
      case "session.float_block": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        const found = this._findBlockInSession(s, payload.block_id);
        if (!found) throw this._rpcError("not_found", "block not found");
        if (found.layer.kind === "floating") throw this._rpcError("conflict", "block already floating");
        found.layer.blocks = found.layer.blocks.filter((b) => b.block_id !== payload.block_id);
        found.layer.layout = this._removeLeaf(found.layer.layout, payload.block_id);
        const layerId = `layer:mock-${++this.seq}`;
        found.win.layers.push({
          layer_id: layerId,
          kind: "floating",
          state: "normal",
          bounds: payload.bounds || [0.15, 0.12, 0.65, 0.68],
          layout: { block_id: payload.block_id },
          blocks: [found.block],
        });
        s.revision = ++this.rev;
        return { layer_id: layerId, revision: s.revision };
      }
      case "session.move_block": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        if (!payload.block_id || !payload.anchor_block_id || payload.block_id === payload.anchor_block_id) {
          throw this._rpcError("bad_request", "move_block requires two distinct block_id and anchor_block_id");
        }
        const src = this._findBlockInSession(s, payload.block_id);
        const dst = this._findBlockInSession(s, payload.anchor_block_id);
        if (!src || !dst) throw this._rpcError("not_found", "block not found");
        src.layer.blocks = src.layer.blocks.filter((b) => b.block_id !== payload.block_id);
        src.layer.layout = this._removeLeaf(src.layer.layout, payload.block_id);
        if (!src.layer.blocks.length && src.layer.kind === "floating") {
          src.win.layers = src.win.layers.filter((l) => l !== src.layer);
        }
        if (src.win !== dst.win && src.win.focused_block_id === payload.block_id) {
          const fallbackBlk = src.win.layers.flatMap((l) => l.blocks || [])[0];
          src.win.focused_block_id = fallbackBlk ? fallbackBlk.block_id : null;
        }
        dst.layer.blocks.push(src.block);
        const dir = payload.direction === "vertical" ? "vertical" : "horizontal";
        const side = payload.side === "before" ? "before" : "after";
        const beforeNode = side === "before" ? { block_id: payload.block_id } : { block_id: payload.anchor_block_id };
        const afterNode = side === "before" ? { block_id: payload.anchor_block_id } : { block_id: payload.block_id };
        dst.layer.layout = this._replaceLeaf(dst.layer.layout, payload.anchor_block_id, {
          split: { direction: dir, ratio: 0.5, before: beforeNode, after: afterNode },
        });
        s.revision = ++this.rev;
        return { created_split_id: `split:mock-${++this.seq}`, revision: s.revision };
      }
      case "session.detach_block": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        const found = this._findBlockInSession(s, payload.block_id);
        if (!found) throw this._rpcError("not_found", "block not found");
        found.layer.blocks = found.layer.blocks.filter((b) => b.block_id !== payload.block_id);
        found.layer.layout = this._removeLeaf(found.layer.layout, payload.block_id);
        s.revision = ++this.rev;
        return { revision: s.revision };
      }
      case "session.own_block": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        if (
          !Array.isArray(payload.block_ids) ||
          !payload.block_ids.length ||
          !payload.block_ids.every((id) => typeof id === "string" && id.trim().length > 0)
        ) {
          throw this._rpcError("bad_request", "session.own_block requires non-empty string block_ids");
        }
        if (payload.mode !== undefined && !["request", "take"].includes(payload.mode)) {
          throw this._rpcError("bad_request", "session.own_block mode must be 'request' or 'take'");
        }
        for (const bid of payload.block_ids) {
          const found = this._findBlockInSession(s, bid);
          if (found) found.block.owner = this.clientId;
        }
        s.revision = ++this.rev;
        return {};
      }
      case "session.disown_block":
        if (!payload.session_id) throw this._rpcError("bad_request", "session_id required");
        return {};
      case "block.close": {
        const s = findSess(payload.session_id);
        if (!s) throw this._rpcError("session_not_found", "session not found");
        const found = this._findBlockInSession(s, payload.block_id);
        if (!found) throw this._rpcError("not_found", "block not found");
        const snapWin = structuredClone(found.win);
        const wIdx = s.windows.indexOf(found.win);
        found.layer.blocks = found.layer.blocks.filter((b) => b.block_id !== payload.block_id);
        found.layer.layout = this._removeLeaf(found.layer.layout, payload.block_id);
        if (!found.layer.blocks.length) {
          if (found.layer.kind === "floating") {
            found.win.layers = found.win.layers.filter((l) => l !== found.layer);
          } else {
            s.windows.splice(wIdx, 1);
            if (s.active_window_id === found.win.window_id) {
              s.active_window_id = s.windows[0]?.window_id || null;
            }
          }
        } else {
          found.win.focused_block_id = found.layer.blocks[0].block_id;
        }
        if (payload.undoable || payload.undoable_for_secs) {
          this.undoStack.push({ until: Date.now() + (payload.undoable_for_secs || 60) * 1000, kind: "window_restore", sessionId: s.session_id, data: snapWin, idx: wIdx });
        }
        s.revision = ++this.rev;
        return { revision: s.revision };
      }
      case "client.undo_close": {
        this.undoStack = this.undoStack.filter(entry => entry.until > Date.now());
        const top = this.undoStack.pop();
        if (!top) throw this._rpcError("not_found", "nothing left to undo");
        if (top.kind === "session") {
          sessions.splice(Math.min(top.idx, sessions.length), 0, top.data);
          return { session_id: top.data.session_id, window_id: top.data.active_window_id };
        }
        const s = findSess(top.sessionId);
        if (!s) throw this._rpcError("not_found", "session gone");
        if (top.kind === "window") {
          s.windows.splice(Math.min(top.idx, s.windows.length), 0, top.data);
        } else {
          const existingIdx = s.windows.findIndex((w) => w.window_id === top.data.window_id);
          if (existingIdx >= 0) s.windows[existingIdx] = top.data;
          else s.windows.splice(Math.min(top.idx, s.windows.length), 0, top.data);
        }
        s.active_window_id = top.data.window_id;
        s.revision = ++this.rev;
        return { session_id: s.session_id, window_id: top.data.window_id, block_id: top.data.focused_block_id };
      }
      case "block.event": {
        if (payload.event?.type === "paste" && typeof payload.event.payload?.text === "string") {
          this._emit(payload.block_id, payload.event.payload.text);
          return {};
        }
        if (payload.event?.type === "focus") return {};
        throw this._rpcError("bad_request", "unsupported block.event");
      }
      case "block.method": {
        const bm = payload.method;
        if (bm === "ports") {
          // Authentic Rex 1.0.1 rev-31 `com.superlogical.terminal.ports` response shape:
          // top-level `processes[]` joined to `ports[]` by `pid`!
          const now = new Date().toISOString();
          return {
            status: "ok",
            ports: [
              { port: 3000, protocol: "tcp", address: "127.0.0.1", pid: 4120, first_seen_at: now },
              { port: 8080, protocol: "tcp", address: "127.0.0.1", pid: 5381, first_seen_at: now },
            ],
            processes: [
              { pid: 4120, user_id: 1000, name: "node", argv0: "vite", cwd: "/workspace/rex-rune-web-client" },
              { pid: 5381, user_id: 1000, name: "api-server", argv0: "./api-server", cwd: "/workspace/rex-rune-web-client" },
            ],
          };
        }
        if (bm === "program_resume_records") {
          // Authentic Rex 1.0.1 rev-31 shape: untrusted records OMIT `trusted` and set `untrusted_reason`!
          return {
            records: [
              {
                owner: "agent",
                program: "nvim",
                command: ["nvim", "src/lib.rs"],
                cwd: "/workspace/rex-rune-web-client",
                trusted: true,
                reported_at: new Date().toISOString(),
              },
              {
                owner: "user",
                program: "custom-script",
                command: ["sh", "-c", "echo hi; ls"],
                cwd: "/tmp",
                untrusted_reason: "no_rule",
                reported_at: new Date().toISOString(),
              },
            ],
          };
        }
        if (bm === "list_dir") {
          const base = payload.args?.path || "/workspace/rex-rune-web-client";
          if (base === "/nonexistent") {
            return { path: base, home: "/workspace", status: "missing", truncated: false, entries: [] };
          }
          return {
            path: base,
            home: "/workspace",
            status: "ok",
            truncated: false,
            entries: [
              { name: "crates" },
              { name: "web" },
              { name: "benchmarks" },
              { name: "README.md", file: true },
              { name: "Cargo.toml", file: true },
            ],
          };
        }
        // Authentic Rex 1.0.1 rev-31 `pwd` returns a `file://host/path` URL!
        if (bm === "pwd") return { pwd: "file://localhost/workspace/rex-rune-web-client" };
        if (bm === "process") {
          return {
            child: { pid: 1024, user_id: 1000, name: "bash" },
            foreground: { pid: 1024, user_id: 1000, name: "bash" },
          };
        }
        if (bm === "blob_read") {
          return { id: payload.args?.id || 1, data: "", total: 0, eof: true };
        }
        if (bm === "format") return { content: "", truncated: false };
        if (bm === "resize" || bm === "clear" || bm === "reset" || bm === "program_status") return { records: [] };
        throw this._rpcError("method_not_allowed", `unknown block method: ${bm}`);
      }
      default:
        throw this._rpcError("method_not_allowed", `unknown RPC method: ${method}`);
    }
  }
}
