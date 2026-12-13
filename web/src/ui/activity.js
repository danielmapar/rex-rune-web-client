// Rex Rune 0.19.0 Activity Center & Notification Engine.
// Tracks OSC 7501 program activity, OSC 9;4 progress bars, and terminal BEL per block/tab.
// Follows Rex Rune's "Quiet when healthy" rule: attention chip surfaces ONLY unmuted off-screen
// tabs that need input ("needs you") or failed ("error").

const STATE_RANK = Object.freeze({ idle: 0, working: 1, done: 2, paused: 3, waiting: 4, error: 5 });
const MAX_RECORDS_PER_BLOCK = 64;

export class ActivityTracker {
  constructor({ onChange = () => {}, onMuteChange = null } = {}) {
    this.onChange = onChange;
    this.onMuteChange = onMuteChange;
    // blockId -> { state, label, detail, ts, bell, progressState, progressPct, records: Map<id, {state,label,detail,ts}> }
    this.byBlock = new Map();
    this.mutedTabs = new Set();   // windowId
    this.audioCtx = null;
  }

  _recomputeBlock(entry) {
    let bestState = "idle";
    let bestLabel = "";
    let bestDetail = "";
    let bestTs = entry.ts || 0;
    if (entry.records && entry.records.size) {
      for (const rec of entry.records.values()) {
        const rRank = STATE_RANK[rec.state] || 0;
        const bRank = STATE_RANK[bestState] || 0;
        if (rRank > bRank || (rRank === bRank && (rec.ts || 0) >= bestTs)) {
          bestState = rec.state || "idle";
          bestLabel = rec.label || "";
          bestDetail = rec.detail || "";
          bestTs = rec.ts || bestTs;
        }
      }
    }
    entry.state = bestState;
    entry.label = bestLabel;
    entry.detail = bestDetail;
    entry.ts = bestTs || Date.now();
    return entry;
  }

  _ensureEntry(blockId) {
    let entry = this.byBlock.get(blockId);
    if (!entry) {
      entry = {
        state: "idle",
        label: "",
        detail: "",
        ts: Date.now(),
        bell: false,
        progressState: 0,
        progressPct: 0,
        records: new Map(),
      };
      this.byBlock.set(blockId, entry);
    } else if (!(entry.records instanceof Map)) {
      entry.records = new Map();
    }
    return entry;
  }

  loadMuted(list) {
    this.mutedTabs = new Set(Array.isArray(list) ? list : []);
  }

  exportMuted() {
    return [...this.mutedTabs];
  }

  isMuted(windowId) {
    return Boolean(windowId && this.mutedTabs.has(windowId));
  }

  toggleMute(windowId) {
    if (!windowId) return false;
    if (this.mutedTabs.has(windowId)) this.mutedTabs.delete(windowId);
    else this.mutedTabs.add(windowId);
    this.onMuteChange?.(this.exportMuted());
    this.onChange();
    return this.mutedTabs.has(windowId);
  }

  getBlock(blockId) {
    return this.byBlock.get(blockId) || null;
  }

  recordOsc7501(blockId, parsed, { isVisible = false, windowId = null, muted = false, settings = {}, tabName = "" } = {}) {
    if (!parsed) return;
    const entry = this._ensureEntry(blockId);
    const recId = String(parsed.id ?? "");
    const prevRec = entry.records.get(recId);
    let changed = false;
    if (parsed.clear) {
      // Per Rex OSC 7501 spec, `state=clear` removes the target record AND its entire subtree beneath it (S3-R7-P2-2)!
      if (!recId) {
        changed = entry.records.size > 0;
        entry.records.clear();
      } else {
        const prefix = `${recId}/`;
        for (const k of [...entry.records.keys()]) {
          if (k === recId || k.startsWith(prefix)) {
            entry.records.delete(k);
            changed = true;
          }
        }
      }
    } else {
      if (!prevRec && entry.records.size >= MAX_RECORDS_PER_BLOCK) {
        const oldestKey = entry.records.keys().next().value;
        if (oldestKey !== undefined) entry.records.delete(oldestKey);
      }
      // Each Rex status report fully replaces the record (no stale label carry-over, S3-R6-P3-2).
      const nextRec = {
        state: parsed.state || "idle",
        label: parsed.label || "",
        detail: parsed.detail || "",
        ts: Date.now(),
      };
      changed =
        !prevRec ||
        prevRec.state !== nextRec.state ||
        prevRec.label !== nextRec.label ||
        prevRec.detail !== nextRec.detail;
      entry.records.set(recId, nextRec);
    }
    this._recomputeBlock(entry);
    const isTabMuted = muted || this.isMuted(windowId);
    // Notify only when state or message text actually changed so repeated identical reports don't spam (S3-R6-P3-4).
    if (changed && !parsed.clear && !isVisible && !isTabMuted && (parsed.state === "waiting" || parsed.state === "error" || parsed.state === "done")) {
      this._notifyIfAllowed(tabName, parsed.state, parsed.detail || parsed.label, settings);
    }
    this.onChange();
  }

  /** Removes specific status record IDs (`{ ids: [...], reason }` from Rex 1.0.1 `program_status_removed`). */
  removeStatusRecords(blockId, ids) {
    const entry = this.byBlock.get(blockId);
    if (!entry || !(entry.records instanceof Map)) return;
    const list = Array.isArray(ids) ? ids : (ids !== undefined && ids !== null ? [ids] : []);
    if (!list.length) {
      entry.records.clear();
    } else {
      for (const rawId of list) {
        entry.records.delete(String(rawId ?? ""));
      }
    }
    this._recomputeBlock(entry);
    this.onChange();
  }

  clearOsc7501(blockId) {
    this.removeStatusRecords(blockId, []);
  }

  /**
   * Reconciles a block's status records from `com.superlogical.terminal.program_status` on connect/reconnect.
   * Preserves live-touched `preserveIds` and excludes stale snapshot entries matching `ignorePrefixes`
   * (e.g. `id=build:state=clear` subtree clears) or `ignoreAll` (root `state=clear`) (S3-R6-P2-2 / S4-R8-P2-02).
   */
  syncBlockRecords(blockId, recordsArray, { preserveIds = null, ignorePrefixes = null, ignoreAll = false } = {}) {
    const entry = this._ensureEntry(blockId);
    if (ignoreAll) {
      this._recomputeBlock(entry);
      this.onChange();
      return;
    }
    const keep = preserveIds instanceof Set ? preserveIds : null;
    const prefixes = ignorePrefixes instanceof Set && ignorePrefixes.size ? [...ignorePrefixes] : null;
    const isIgnoredPrefix = (id) =>
      Boolean(prefixes && prefixes.some((p) => id === p || id.startsWith(`${p}/`)));

    for (const key of [...entry.records.keys()]) {
      if (!keep || !keep.has(key)) {
        entry.records.delete(key);
      }
    }
    if (Array.isArray(recordsArray)) {
      for (const rec of recordsArray.slice(0, MAX_RECORDS_PER_BLOCK)) {
        if (!rec || typeof rec !== "object") continue;
        const recId = String(rec.id ?? "");
        if ((keep && keep.has(recId)) || isIgnoredPrefix(recId)) continue;
        if (!entry.records.has(recId) && entry.records.size >= MAX_RECORDS_PER_BLOCK) {
          // Reserve capacity for preserved live records; never evict them to admit older snapshot entries (S4-R7-P2-02)!
          break;
        }
        entry.records.set(recId, {
          state: rec.state || "idle",
          label: rec.label || "",
          detail: rec.detail || "",
          ts: Date.now(),
        });
      }
    }
    this._recomputeBlock(entry);
    this.onChange();
  }

  recordProgress(blockId, state, percent) {
    const entry = this._ensureEntry(blockId);
    entry.progressState = state;
    entry.progressPct = percent;
    if (state === 0) {
      entry.progressState = 0;
      entry.progressPct = 0;
    }
    entry.ts = Date.now();
    this.onChange();
  }

  recordBell(blockId, { isVisible = false, windowId = null, muted = false, settings = {}, tabName = "" } = {}) {
    const entry = this._ensureEntry(blockId);
    const isTabMuted = muted || this.isMuted(windowId);
    entry.bell = !isVisible && !isTabMuted;
    entry.ts = Date.now();
    if (!isVisible && !isTabMuted) {
      this._notifyIfAllowed(tabName, "bell", "Terminal bell", settings);
    }
    this.onChange();
  }

  markWindowSeen(blockIds) {
    let changed = false;
    for (const bid of blockIds) {
      const st = this.byBlock.get(bid);
      if (!st) continue;
      let blockDirty = false;
      if (st.bell) {
        st.bell = false;
        blockDirty = true;
      }
      if (st.records instanceof Map) {
        for (const [k, rec] of st.records.entries()) {
          if (rec.state === "done") {
            st.records.set(k, { ...rec, state: "idle" });
            blockDirty = true;
          }
        }
      }
      if (blockDirty) {
        this._recomputeBlock(st);
        changed = true;
      }
    }
    if (changed) this.onChange();
  }

  pruneBlocks(validBlockIds) {
    for (const bid of [...this.byBlock.keys()]) {
      if (!validBlockIds.has(bid)) this.byBlock.delete(bid);
    }
  }

  clearAll() {
    this.byBlock.clear();
    this.onChange();
  }

  /** Computes aggregate attention summary for a window (array of block IDs). */
  summarizeWindow(windowId, blockIds) {
    const muted = this.isMuted(windowId);
    let priority = "idle";
    let detail = "";
    let bell = false;
    let progressState = 0;
    let progressPct = 0;
    let ts = 0;

    const rank = { idle: 0, working: 1, done: 2, paused: 3, waiting: 4, error: 5 };
    for (const bid of blockIds) {
      const st = this.byBlock.get(bid);
      if (!st) continue;
      if (st.bell && !muted) bell = true;
      if (st.progressState) {
        progressState = st.progressState;
        progressPct = st.progressPct || 0;
      }
      if ((rank[st.state] || 0) >= (rank[priority] || 0)) {
        priority = st.state || "idle";
        detail = st.detail || st.label || "";
        ts = Math.max(ts, st.ts || 0);
      }
    }
    return { muted, state: priority, detail, bell, progressState, progressPct, ts };
  }

  /** Summarizes unmuted off-screen tabs for the toolbar Activity chip & top nav badge. */
  globalSummary(entries, activeWindowId) {
    let waiting = 0;
    let errors = 0;
    for (const e of entries) {
      if (e.windowId === activeWindowId) continue;
      if (e.summary.muted) continue;
      if (e.summary.state === "waiting") waiting++;
      else if (e.summary.state === "error") errors++;
    }
    const totalAttention = waiting + errors;
    const severity = errors > 0 ? "crit" : (waiting > 0 ? "warn" : "ok");
    return { waiting, errors, totalAttention, severity };
  }

  _notifyIfAllowed(tabName, state, detail, settings) {
    if (settings.chime) this.playChime(state === "error" ? 360 : 660);
    if (settings.desktopNotifications && typeof Notification === "function" && Notification.permission === "granted") {
      try {
        new Notification(`Rex · ${tabName || "Terminal"}`, {
          body: detail || (state === "waiting" ? "Needs your input" : `Status: ${state}`),
          silent: true,
        });
      } catch {}
    }
  }

  playChime(freq = 660) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!this.audioCtx) this.audioCtx = new Ctx();
      const now = this.audioCtx.currentTime;
      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.06, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
      osc.connect(gain);
      gain.connect(this.audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.17);
    } catch {}
  }
}
