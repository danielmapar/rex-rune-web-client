import { collectWindowBlocks, getSessionId, getSessionWindows, getWindowId, rexRpc } from "../rex-schema.js";

export function closePolicy(revision, seconds = 60, skipped = false) {
  if (revision < 20) return {};
  if (skipped && revision >= 33) return { undoable_for_secs: 600 };
  if (!seconds) return {};
  if (revision < 33) return { undoable: true };
  return { undoable_for_secs: [30, 60, 120, 300].includes(seconds) ? seconds : 60 };
}

export class CloseHistory {
  constructor(slot) {
    this.slot = slot;
    this.reset();
  }

  reset() {
    clearTimeout(this.timer);
    this.until = [];
    this.slot.undoAvailable = false;
  }

  refresh() {
    clearTimeout(this.timer);
    const now = performance.now();
    this.until = this.until.filter(time => time > now).slice(-256);
    this.slot.undoAvailable = this.until.length > 0;
    if (this.until.length) {
      this.timer = setTimeout(() => {
        this.refresh();
        this.slot._renderChrome();
      }, Math.ceil(Math.min(...this.until) - now));
    }
  }

  async close(desc, skipped) {
    const slot = this.slot;
    const gen = slot.connGen;
    const policy = closePolicy(slot.serverInfo.apiRevision, slot.settings.undoSeconds, skipped);
    const start = performance.now();
    await slot._rpc({ method: desc.method, payload: { ...desc.payload, ...policy } });
    if (slot.connGen !== gen || slot.slotClosed) throw new Error("Connection changed");
    const seconds = policy.undoable_for_secs || (policy.undoable ? 60 : 0);
    if (seconds) this.until.push(start + seconds * 1000);
    this.refresh();
    return seconds;
  }

  // Only skip the question when every pane is positively identified as
  // running its own foreground shell. Missing process rights require a prompt.
  async request(session, ids, options) {
    const slot = this.slot;
    if (!slot.settings.confirmClose) return options.onConfirm();
    if (slot.settings.confirmIfRunning && slot.serverInfo.apiRevision >= 33 && slot.attachedSessions.has(session) &&
        ids.length && ids.length <= 16) {
      const gen = slot.connGen;
      const selected = slot.activeSessionId;
      const view = slot.views.get(session);
      const epoch = slot.slots.selectionEpoch;
      const idle = await Promise.all(ids.map(async id => {
        const read = method => slot._rpc(rexRpc.blockMethod(session, id, method, {}), 2000);
        const [status, process] = await Promise.all([read("program_status"), read("process")]);
        const pid = process?.foreground?.pid;
        return Number.isSafeInteger(pid) && pid > 0 && process.child?.pid === pid &&
          /^(ba|da|z|fi|k)?sh$/.test(process.foreground.name) && status?.records?.length === 0;
      })).catch(() => []);
      if (gen !== slot.connGen || slot.slotClosed || slot.slots.selectionEpoch !== epoch ||
          selected !== slot.activeSessionId || slot.views.get(session) !== view || slot.modals.isOpen()) {
        if (!slot.slotClosed) slot._toast("The workspace changed. Close cancelled.", "warn");
        return;
      }
      if (slot.windowFocused && idle.length && idle.every(Boolean)) return options.onConfirm(true);
    }
    slot.modals.openConfirm({ ...options, onConfirm: () => options.onConfirm(false) });
  }
}

export function blocksFor(windows) {
  return windows.flatMap(win => collectWindowBlocks(win).map(block => block.block_id));
}

export const TRANSFER_REQUIREMENT = "Requires Rex API 22 or later";

// Moving or closing the last tab can remove its session before we receive
// session_destroyed. Confirm removal against the current membership list.
export async function refreshSource(slot, session, gen) {
  try {
    await slot._refreshSessionView(session, gen);
  } catch (err) {
    if (slot.slotClosed || gen !== slot.connGen || slot.destroyedSessions.has(session)) return;
    const seq = ++slot.sessionListSeq;
    await slot._applyAcceptedSessionList(await slot._rpc(rexRpc.listSessions()), seq, gen);
    if (slot.sessions.some(s => getSessionId(s) === session)) throw err;
  }
}

export async function transferTab(slot, session, windowId, target, follow = true) {
  if (slot.serverInfo.apiRevision < 22) return slot._toast(TRANSFER_REQUIREMENT, "warn");
  if (!target || !windowId || target === session) return;
  const gen = slot.connGen;
  const canFollow = follow && slot._navigationGuard();
  const pinned = slot.pinned.has(windowId);
  const index = getSessionWindows(slot.views.get(session)).findIndex(w => getWindowId(w) === windowId);
  if (index < 0) return;
  const current = () => !slot.slotClosed && gen === slot.connGen;
  try {
    await slot._rpc(rexRpc.transferWindow(session, windowId, target, null, follow));
  } catch (err) {
    if (current()) slot._toast("Transfer tab failed. " + err.message, "warn");
    return;
  }
  if (!current()) return;
  // The server already moved the window. Refresh both views independently
  // and preserve the pin even if a session event raced the RPC response.
  const results = await Promise.allSettled([refreshSource(slot, session, gen), slot._refreshSessionView(target, gen)]);
  if (!current()) return;
  if (!slot.destroyedSessions.has(target) && (pinned || slot.pinned.has(windowId))) slot.pinned.set(windowId, target);
  if (canFollow && canFollow()) {
    slot.activeSessionId = target;
    slot.activeWindowId = windowId;
  } else if (slot.activeSessionId === session && slot.activeWindowId === windowId) {
    const wins = getSessionWindows(slot.views.get(session));
    slot.activeWindowId = getWindowId(wins[index] || wins.at(-1)) || null;
  }
  slot._ensureActiveSelection();
  slot._renderAll();
  slot._syncSubscriptions();
  if (results.some(r => r.status === "rejected")) slot._toast("Tab moved. Reconnect to refresh the tab list.", "warn");
}
