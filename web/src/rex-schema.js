// Canonical Superlogical Rex 1.0.1 (API Revision 31) Schema Adapters & Layout Helpers.
// Zero DOM dependencies — unit-tested directly against real rev-31 request/response fixtures.

export const MIN_SPLIT_RATIO = 0.15;
export const MAX_SPLIT_RATIO = 0.85;

export const SHELL_LAYOUT = Object.freeze({
  block: Object.freeze({
    flavor: "com.superlogical.terminal.shell",
  }),
});

/** Clamps a split ratio strictly inside Rex's (0, 1) bounds [0.15, 0.85]. */
export function clampSplitRatio(ratio) {
  const n = Number(ratio);
  if (!Number.isFinite(n)) return 0.5;
  return Math.round(Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, n)) * 1000) / 1000;
}

/** Extracts canonical session ID (`session_id` in Rex rev 31, falling back to `id`). */
export function getSessionId(session) {
  return session?.session_id || session?.id || "";
}

/** Extracts canonical window ID (`window_id` in Rex rev 31, falling back to `id`). */
export function getWindowId(win) {
  return win?.window_id || win?.id || "";
}

/** Extracts windows array from a `session.view` response. */
export function getSessionWindows(view) {
  if (!view || typeof view !== "object") return [];
  if (Array.isArray(view.windows)) return view.windows;
  return [];
}

/** Returns the active window object from a Rex `session.view` snapshot. */
export function getActiveWindow(view) {
  const wins = getSessionWindows(view);
  if (!wins.length) return null;
  if (view.active_window_id) {
    const found = wins.find((w) => getWindowId(w) === view.active_window_id);
    if (found) return found;
  }
  return wins[0];
}

/** Returns the primary tiled layer of a Rex rev-31 window. */
export function getTiledLayer(win) {
  const layers = Array.isArray(win?.layers) ? win.layers : [];
  return layers.find((l) => l?.kind === "tiled") || layers[0] || null;
}

/** Returns all floating layers of a Rex rev-31 window. */
export function getFloatingLayers(win) {
  const layers = Array.isArray(win?.layers) ? win.layers : [];
  return layers.filter((l) => l?.kind === "floating");
}

/** Returns active zoomed block ID on a Rex window, if any. */
export function getZoomedBlockId(win) {
  return win?.zoomed_block_id || win?.tiled_zoomed_block_id || null;
}

/**
 * Collects all blocks belonging to a Rex rev-31 window (tiled + floating).
 * Pass `{ includeMinimized: false }` when computing only server-visible blocks; defaults to `true`
 * so authoritative server membership never misclassifies minimized floating blocks as orphans!
 */
export function collectWindowBlocks(win, { includeMinimized = true } = {}) {
  if (!win || typeof win !== "object") return [];
  const out = [];
  const seen = new Set();

  // Canonical Rex 1.0.1 rev-31 `layers[].blocks` structure.
  if (Array.isArray(win.layers)) {
    for (const layer of win.layers) {
      if (!includeMinimized && layer?.state === "minimized") continue;
      const blocks = Array.isArray(layer?.blocks) ? layer.blocks : [];
      for (const blk of blocks) {
        if (!blk?.block_id || seen.has(blk.block_id)) continue;
        seen.add(blk.block_id);
        out.push({
          block_id: blk.block_id,
          label: blk.label || "",
          title: blk.title || "",
          process: blk.process || "",
          pwd: blk.pwd || "",
          owner: blk.owner || null,
          flavor: blk.flavor || "com.superlogical.terminal.shell",
          layerKind: layer.kind || "tiled",
          layerState: layer.state || "normal",
          layerId: layer.layer_id || layer.id || null,
        });
      }
    }
    if (out.length) return out;
  }

  // Fallback walk for raw split-node fixtures.
  const walk = (node, layerKind = "tiled") => {
    if (!node || typeof node !== "object") return;
    if (node.block_id && !seen.has(node.block_id)) {
      seen.add(node.block_id);
      out.push({
        block_id: node.block_id,
        label: node.label || "",
        title: node.title || "",
        process: node.process || "",
        pwd: node.pwd || "",
        owner: node.owner || null,
        flavor: node.flavor || "com.superlogical.terminal.shell",
        layerKind,
      });
      return;
    }
    if (node.block) walk(node.block, layerKind);
    if (node.split) {
      walk(node.split.before, layerKind);
      walk(node.split.after, layerKind);
    }
    if (Array.isArray(node.children)) {
      for (const ch of node.children) walk(ch, layerKind);
    }
  };
  walk(win.layout || win.root || win, "tiled");
  return out;
}

/** Leftmost/topmost leaf `block_id` inside a Rex binary split tree. */
export function firstLeafBlockId(node) {
  if (!node || typeof node !== "object") return null;
  if (node.block_id) return node.block_id;
  if (node.block?.block_id) return node.block.block_id;
  if (node.split) return firstLeafBlockId(node.split.before) || firstLeafBlockId(node.split.after);
  return null;
}

/** Rightmost/bottommost leaf `block_id` inside a Rex binary split tree. */
export function lastLeafBlockId(node) {
  if (!node || typeof node !== "object") return null;
  if (node.block_id) return node.block_id;
  if (node.block?.block_id) return node.block.block_id;
  if (node.split) return lastLeafBlockId(node.split.after) || lastLeafBlockId(node.split.before);
  return null;
}

/** Extracts exact `(direction, before_block_id, after_block_id)` required by Rex `session.resize_pane`. */
export function resizeAnchorsForSplit(split) {
  if (!split) return null;
  const beforeBlockId = lastLeafBlockId(split.before);
  const afterBlockId = firstLeafBlockId(split.after);
  if (!beforeBlockId || !afterBlockId || beforeBlockId === afterBlockId) return null;
  return {
    direction: split.direction === "vertical" ? "vertical" : "horizontal",
    before_block_id: beforeBlockId,
    after_block_id: afterBlockId,
  };
}

/** Resolves effective tiled layout root for a Rex window (honoring zoom). */
export function resolveRenderLayout(win) {
  const zoomed = getZoomedBlockId(win);
  if (zoomed) {
    return { block_id: zoomed, zoomed: true };
  }
  const tiled = getTiledLayer(win);
  if (tiled?.layout) return tiled.layout;
  if (win?.layout) return win.layout;
  const blocks = collectWindowBlocks(win);
  if (blocks.length) return { block_id: blocks[0].block_id };
  return null;
}

// ---- Canonical Rex 1.0.1 Rev-31 RPC Request Builders (additionalProperties: false safe!) ----

export const rexRpc = Object.freeze({
  attachAll: () => ({ method: "session.attach_all", payload: { event_scope: "all" } }),
  attach: (sessionId) => ({ method: "session.attach", payload: { session_id: sessionId } }),
  listSessions: () => ({ method: "session.list", payload: {} }),
  viewSession: (sessionId) => ({ method: "session.view", payload: { session_id: sessionId } }),
  createSession: (label = "") => {
    const payload = { initial_windows: [{ window_label: "shell", layout: SHELL_LAYOUT }] };
    const clean = String(label || "").trim().slice(0, 128);
    if (clean) payload.label = clean;
    return { method: "session.create", payload };
  },
  destroySession: (sessionId, undo = { undoable: true }) => ({
    method: "session.destroy",
    payload: { session_id: sessionId, ...undo },
  }),
  setSessionLabel: (sessionId, label) => ({
    method: "session.set_label",
    payload: { session_id: sessionId, label: String(label || "").slice(0, 128) },
  }),
  moveSession: (sessionId, beforeSessionId = null) => {
    const payload = { session_id: sessionId };
    if (beforeSessionId) payload.before_session_id = beforeSessionId;
    return { method: "session.move", payload };
  },
  newWindow: (sessionId, windowLabel = "shell") => ({
    method: "session.new_window",
    payload: {
      session_id: sessionId,
      window_label: String(windowLabel || "shell").slice(0, 128),
      layout: SHELL_LAYOUT,
      focus: true,
    },
  }),
  closeWindow: (sessionId, windowId, undo = { undoable: true }) => ({
    method: "session.close_window",
    payload: { session_id: sessionId, window_id: windowId, ...undo },
  }),
  focusWindow: (sessionId, windowId) => ({
    method: "session.focus_window",
    payload: { session_id: sessionId, window_id: windowId },
  }),
  setWindowLabel: (sessionId, windowId, label) => ({
    method: "session.set_window_label",
    payload: { session_id: sessionId, window_id: windowId, label: String(label || "").slice(0, 128) },
  }),
  moveWindow: (sessionId, windowId, beforeWindowId = null) => {
    const payload = { session_id: sessionId, window_id: windowId };
    if (beforeWindowId) payload.before_window_id = beforeWindowId;
    return { method: "session.move_window", payload };
  },
  transferWindow: (sessionId, windowId, toSessionId, beforeWindowId = null, focus = true) => {
    const payload = {
      session_id: sessionId,
      window_id: windowId,
      to_session_id: toSessionId,
      ...(focus ? { focus: true } : {}),
    };
    if (beforeWindowId) payload.before_window_id = beforeWindowId;
    return { method: "session.transfer_window", payload };
  },
  newSplit: (sessionId, anchorId, dir = "right") => {
    const direction = (dir === "up" || dir === "down" || dir === "vertical") ? "vertical" : "horizontal";
    const side = (dir === "left" || dir === "up" || dir === "before") ? "before" : "after";
    return {
      method: "session.new_split",
      payload: {
        session_id: sessionId,
        anchor_id: anchorId,
        direction,
        side,
        layout: SHELL_LAYOUT,
        focus: true,
      },
    };
  },
  resizePane: (sessionId, split, ratio) => {
    const anchors = resizeAnchorsForSplit(split);
    if (!anchors) return null;
    return {
      method: "session.resize_pane",
      payload: {
        session_id: sessionId,
        ...anchors,
        ratio: clampSplitRatio(ratio),
      },
    };
  },
  focusBlock: (sessionId, blockId) => ({
    method: "session.focus_block",
    payload: { session_id: sessionId, block_id: blockId },
  }),
  setBlockLabel: (sessionId, blockId, label) => ({
    method: "session.set_block_label",
    payload: { session_id: sessionId, block_id: blockId, label: String(label || "").slice(0, 128) },
  }),
  zoomBlock: (sessionId, blockId, zoom) => ({
    method: "session.zoom_block",
    payload: { session_id: sessionId, block_id: blockId, zoom: Boolean(zoom) },
  }),
  swapBlocks: (sessionId, blockId, otherBlockId) => ({
    method: "session.swap_blocks",
    payload: { session_id: sessionId, block_id: blockId, other_block_id: otherBlockId },
  }),
  moveBlock: (sessionId, blockId, anchorBlockId, direction = "horizontal", side = "after") => ({
    method: "session.move_block",
    payload: {
      session_id: sessionId,
      block_id: blockId,
      anchor_block_id: anchorBlockId,
      direction: direction === "vertical" ? "vertical" : "horizontal",
      side: side === "before" ? "before" : "after",
    },
  }),
  detachBlock: (sessionId, blockId) => ({
    method: "session.detach_block",
    payload: { session_id: sessionId, block_id: blockId },
  }),
  ownBlock: (sessionId, blockIds, mode = "take") => ({
    method: "session.own_block",
    payload: { session_id: sessionId, block_ids: blockIds, mode },
  }),
  closeBlock: (sessionId, blockId, undo = { undoable: true }) => ({
    method: "block.close",
    payload: { session_id: sessionId, block_id: blockId, ...undo },
  }),
  undoClose: () => ({ method: "client.undo_close", payload: {} }),
  serverVersion: () => ({ method: "server.version", payload: {} }),
  blockResize: (sessionId, blockId, columns, rows) => ({
    method: "block.method",
    payload: { session_id: sessionId, block_id: blockId, method: "resize", args: { columns, rows } },
  }),
  blockFormat: (sessionId, blockId, maxBytes = 131_072) => ({
    method: "block.method",
    payload: { session_id: sessionId, block_id: blockId, method: "format", args: { format: "vt", max_bytes: maxBytes } },
  }),
  blockBlobRead: (sessionId, blockId, id, offset = 0, maxBytes = 131_072) => ({
    method: "block.method",
    payload: { session_id: sessionId, block_id: blockId, method: "blob_read", args: { id, offset, max_bytes: maxBytes } },
  }),
  blockPaste: (sessionId, blockId, text) => ({
    method: "block.event",
    payload: { session_id: sessionId, block_id: blockId, event: { type: "paste", payload: { text } } },
  }),
  blockMethod: (sessionId, blockId, method, args = {}) => ({
    method: "block.method",
    payload: { session_id: sessionId, block_id: blockId, method, args },
  }),
});
