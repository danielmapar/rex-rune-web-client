// Full Rex Rune Web Workspace Orchestrator.
// Combines Rust WASM SIMD128 VT core + Zero-Copy WebGL2 Instanced Renderer +
// Rex 1.0.1 API Revision 31 transport + right-click menus, inline tab rename,
// split & floating panes, Vim copy mode, scrollback search, Command Palette,
// Session Switcher, Activity Center, and Settings.

import {
  COPY_ACT_EXITED,
  COPY_ACT_SEARCH_BWD,
  COPY_ACT_SEARCH_FWD,
  COPY_ACT_YANK,
  EV_BELL,
  EV_CWD,
  EV_OSC_133,
  EV_OSC_7501,
  EV_OSC_7577,
  EV_OSC_9_4,
  EV_SYNC_ACTIVE,
  EV_TITLE,
  MODE_APP_CURSOR,
  MODE_BRACKETED_PASTE,
  MODE_CURSOR_VISIBLE,
  MODE_MOUSE_ANY,
  MODE_MOUSE_BUTTON,
  MODE_MOUSE_SGR,
  MODE_MOUSE_X10,
  loadRexRuneWasm,
} from "../wasm-bridge.js";
import { WebGL2TerminalRenderer } from "../renderer-webgl2.js";
import { Canvas2DTerminalRenderer } from "../renderer-canvas2d.js";
import {
  clampSplitRatio,
  collectWindowBlocks,
  getActiveWindow,
  getFloatingLayers,
  getSessionId,
  getSessionWindows,
  getWindowId,
  getZoomedBlockId,
  resolveRenderLayout,
  rexRpc,
} from "../rex-schema.js";
import {
  containsControlChars,
  decodeRexPwdUrl,
  encodeKeyEvent,
  hasEmbeddedCredentials,
  isSafeTerminalLink,
  needsPasteConfirm,
  normalizeActivityState,
  normalizeProgressState,
  parseOsc7501,
  resolveSessionLabel,
  resolveTabLabel,
  sanitizeDisplayText,
  sanitizePasteText,
  shellQuoteArg,
} from "../protocol.js";
import { REX_THEMES, applyThemeCssVars, getThemeById } from "../themes.js";
import { matchShortcut } from "../keymap.js";
import { el, icon, setChildren } from "./dom.js";
import { ContextMenuController } from "./context-menu.js";
import { PaletteController } from "./palette.js";
import { ActivityTracker } from "./activity.js";
import { ModalController } from "./modals.js";
import { TerminalInput } from "./terminal-input.js";
import { WorkspaceSlots } from "./slots.js";
import { filterTargets } from "../transport.js";
import { MobileKeyBar } from "./keybar.js";

const SETTINGS_STORAGE_KEY = "rex-rune-web.settings.v1";
const SYNC_OUTPUT_SAFETY_MS = 150;
const MAX_HYDRATE_BYTES = 131_072;
const MAX_HYDRATE_CHUNKS = 512;
const MAX_HYDRATE_TOTAL_BYTES = 8 * 1024 * 1024;
const OPERATOR_MUTATION_RPCS = new Set([
  "session.create",
  "session.destroy",
  "session.move",
  "session.set_label",
  "session.new_window",
  "session.close_window",
  "session.focus_window",
  "session.move_window",
  "session.transfer_window",
  "session.set_window_label",
  "session.set_block_label",
  "session.focus_block",
  "session.new_split",
  "session.resize_pane",
  "session.zoom_block",
  "session.swap_blocks",
  "session.move_block",
  "session.detach_block",
  "session.own_block",
  "session.disown_block",
  "client.undo_close",
  "block.close",
]);

const DEFAULT_SETTINGS = Object.freeze({
  themeId: "midnight",
  density: "comfortable",     // comfortable | compact
  paneHeaders: "density",     // density | always | hover | never
  showTabNumbers: true,
  confirmClose: true,
  confirmPaste: true,
  copyOnSelect: false,
  uiScale: 1.0,
  fontSize: 13.5,
  fontFamily: "'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, monospace",
  lineHeight: 1.25,
  padding: 8,
  scrollback: 20_000,
  renderer: "webgl2",         // webgl2 | canvas2d
  sidebarOpen: true,
  sidebarTab: "sessions",     // sessions | state
  showWorkingWord: false,
  chime: false,
  desktopNotifications: false,
  keyBarMode: "auto",         // auto | always | never
  autocorrect: false,         // off (terminal raw) | on (OS predictive text)
  keyBarHaptics: true,
  keepKeyboardOpen: false,
  openKeyboardManually: false,
  floatingKeyboardHeight: 0,
  keyRepeat: "system",
  keyRepeatDelayMs: 450,
  keyRepeatIntervalMs: 55,
  repeatHeldLetters: false,
  joystickRepeatDelayMs: 280,
  joystickRepeatYMs: 85,
  joystickRepeatXMs: 65,
  shortcuts: {},
  mutedTabs: [],
  customThemes: [],
});

function loadStoredSettings(overrides = {}) {
  let saved = {};
  try {
    const raw = window.localStorage?.getItem(SETTINGS_STORAGE_KEY);
    if (raw) saved = JSON.parse(raw) || {};
  } catch {}
  const defaultSidebarOpen = typeof window === "undefined" ? true : window.innerWidth > 720;
  // Saved user preferences take precedence over host initialSettings defaults.
  return {
    ...DEFAULT_SETTINGS,
    sidebarOpen: defaultSidebarOpen,
    ...(overrides || {}),
    ...saved,
    shortcuts: {
      ...DEFAULT_SETTINGS.shortcuts,
      ...(overrides?.shortcuts || {}),
      ...(saved.shortcuts || {}),
    },
  };
}

function saveStoredSettings(settings) {
  try {
    window.localStorage?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {}
}

export class RexRuneWorkspace {
  constructor(container, options = {}, slots = new WorkspaceSlots(container), initialTarget = null) {
    this.slots = slots;
    this.windowFocused = document.hasFocus() && !document.hidden;
    this.container = container;
    this.options = options;
    this.transport = options.transport;
    this.wasmUrl = options.wasmUrl;
    this.onToast = options.onToast || null;
    this.onAttentionChange = options.onAttentionChange || null;
    this.onTitleChange = options.onTitleChange || null;
    this.onStateChange = options.onStateChange || null;
    this.onViewportChange = options.onViewportChange || null;
    this.keyboardOpen = false;
    this._keyboardWanted = false;
    this._inputEpoch = 0;
    this._vvRaf = 0;
    this._lastVvH = 0;
    this.capabilities = { programResume: true, ...(options.capabilities || {}) };
    this._activePasteModalBlockId = null;
    this.maxIdleReconnectMs = Number.isFinite(options.maxIdleReconnectMs) ? options.maxIdleReconnectMs : 30 * 60 * 1000;
    this.maxIdleReauthCycles = Number.isFinite(options.maxIdleReauthCycles) ? options.maxIdleReauthCycles : 2;
    this.lastOperatorActivityAt = Date.now();
    this.idleReauthCycles = 0;
    this.reauthBufferable = new Set();
    this.reauthPoisoned = new Set();
    this.reauthWarnedBlocks = new Set();
    this.reauthInputQueue = new Map();
    this.pendingClipboardReads = new Map();
    this._lastSubSig = "";
    this._lastSubSessionId = null;
    this.subscribedBlockIds = new Set();
    this._utf8Enc = new TextEncoder();

    slots.settings ??= loadStoredSettings(options.initialSettings);
    this.settings = { ...slots.settings };
    this.wasm = null;
    this.slotClosed = false;
    this.active = true;

    // Connection & Rex state.
    this.connState = "idle";
    this.connDetail = "";
    this.connGen = 0;
    this.gatewayManagedHydration = false;
    this.targets = [];
    this.selectedTargetId = initialTarget;
    this.myClientId = null;
    this.serverInfo = { serverVersion: "", apiRevision: 0 };
    this.sessions = [];
    this.views = new Map();            // sessionId -> Rex rev-31 session view
    this.sessionRevisions = new Map(); // sessionId -> latest accepted revision
    this.sessionEpochs = new Map();    // sessionId -> monotonic destroy/recreate invalidation counter
    this.destroyedSessions = new Set();// sessionIds destroyed or absent from authoritative membership
    this.sessionListSeq = 0;           // monotonic ordering sequence across session.list & destroy events
    this.lastAcceptedListSeq = 0;      // highest applied membership sequence (rejects out-of-order list replies!)
    this.sessionDestroyedAt = new Map();// sessionId -> sessionListSeq when last destroyed
    this.inflightViewSessions = new Map();// sessionId -> active in-flight session.view refcount (S4-R5-P1-03!)
    this.attachedSessions = new Set(); // sessionIds joined via session.attach in current connGen (required by Rex data.connect & own_block!)
    this.pendingProgramStatusSync = new Map();// blockId -> { token, ids, clearPrefixes, clearAll, overflow } ONLY while sync is pending
    this.syncedStatusBlocks = new Set();// blockIds whose initial program_status already synced in this connGen (dedupes bootstrap vs event-first startup!)
    this._programStatusSyncToken = 0;  // monotonic token preventing overlapping syncs from clobbering live state
    this.subGens = new Map();          // blockId -> subscription generation
    this.activeSessionId = null;
    this.activeWindowId = null;
    this.focusedBlockId = null;
    this.inlineRenameWindowId = null;
    this.sidebarFilter = "";
    this.undoAvailable = false;

    // Floating pane state (client overlay geometry + minimized state).
    this.localFloating = new Map();    // blockId -> { x, y, width, height, minimized, z }
    this.nextFloatZ = 25;

    // Navigation history (Back/Forward).
    this.navHistory = [];
    this.navIndex = -1;

    // Live panes: blockId -> pane record.
    this.panes = new Map();
    this.failedBlocks = new Map();
    this.rafId = 0;
    this._chromeRaf = 0;
    this._resizeRaf = 0;
    this.reconnectTimer = 0;
    this.reconnectAttempt = 0;
    this.resizeObserver = null;

    this.activity = new ActivityTracker({
      onMuteChange: (mutedList) => {
        const settings = this.slots.settings;
        settings.mutedByTarget = { ...settings.mutedByTarget, [this.selectedTargetId]: mutedList };
        saveStoredSettings(settings);
        for (const slot of this.slots.items) {
          if (slot !== this && slot.selectedTargetId === this.selectedTargetId) {
            slot.activity.loadMuted(mutedList);
            slot._scheduleChromeRender();
          }
        }
      },
      onChange: () => {
        this._scheduleChromeRender();
        this._emitAttentionSummary();
      },
    });

    this._buildShell();
    this.slots.register(this);
    this.ctxMenu = new ContextMenuController(this.rootEl);
    this.palette = new PaletteController(this.rootEl);
    this.modals = new ModalController(this.rootEl, () => this._resetInput());

    this._applySettingsToDom();
    this._bindGlobalEvents();
    this._paintFocus();
    this._init();
  }

  _createSlot(host, transport, targetId) {
    return new RexRuneWorkspace(host, { ...this.options, transport }, this.slots, targetId);
  }

  _buildShell() {
    this.rootEl = el("div", { class: "rr-root", tabindex: "-1" });
    this.toolbarEl = el("header", { class: "rr-toolbar", role: "toolbar", "aria-label": "Terminal toolbar" });
    this.sidebarHeadEl = el("div", { class: "rr-side-head" });
    this.sidebarFilterInput = el("input", {
      type: "search",
      class: "rr-side-filter",
      value: this.sidebarFilter,
      placeholder: "Filter sessions & tabs…",
      "aria-label": "Filter sessions and tabs",
      onInput: (ev) => {
        this.sidebarFilter = ev.target.value;
        this._renderSidebarBody();
      },
    });
    this.sidebarBodyEl = el("div", { class: "rr-side-body" });
    this.sidebarBodyEl.addEventListener("focusin", ev => {
      if (ev.target.dataset.windowId) this.sidebarSelection = ev.target.dataset.windowId;
    });
    this.sidebarBodyEl.addEventListener("pointermove", ev => {
      if (ev.pointerType !== "mouse" || ev.buttons || !(ev.movementX || ev.movementY)) return;
      const row = ev.target.closest("button[data-window-id]");
      if (row && this.sidebarBodyEl.contains(document.activeElement)) row.focus({ preventScroll: true });
    });
    this.sidebarBodyEl.addEventListener("keydown", ev => {
      const rows = [...this.sidebarBodyEl.querySelectorAll("button[data-window-id]")];
      if (!rows.length) return;
      const i = rows.indexOf(ev.target);
      if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
        ev.preventDefault();
        this._groupActivity(ev.key === "ArrowLeft" ? "sessions" : "state");
      } else if (["ArrowUp", "ArrowDown", "Home", "End"].includes(ev.key)) {
        ev.preventDefault();
        const next = ev.key === "Home" ? 0 : ev.key === "End" ? rows.length - 1 : i + (ev.key === "ArrowDown" ? 1 : -1);
        rows[(next + rows.length) % rows.length].focus();
      }
    });
    this.sidebarEl = el(
      "aside",
      { class: "rr-sidebar", "aria-label": "Sessions and activity" },
      this.sidebarHeadEl,
      this.sidebarFilterInput,
      this.sidebarBodyEl,
    );
    this.sidebarBackdropEl = el("div", {
      class: "rr-sidebar-backdrop",
      hidden: true,
      onClick: () => this._updateSettings({ sidebarOpen: false }),
    });
    this.stageEl = el("main", { class: "rr-stage", "aria-label": "Terminal workspace" });
    this.floatTrayEl = el("div", { class: "rr-float-tray", hidden: true, "aria-label": "Minimized floating panes" });
    this.toastHostEl = el("div", { class: "rr-toasts", "aria-live": "polite" });

    // Hidden accessible IME & keyboard capture sink for the focused pane.
    this.imeEl = el("textarea", {
      class: "rr-ime-sink",
      "aria-label": "Terminal input",
      autocomplete: "off",
      autocorrect: "off",
      autocapitalize: "off",
      spellcheck: "false",
    });

    this.bodyEl = el("div", { class: "rr-body" }, this.sidebarBackdropEl, this.sidebarEl, this.stageEl);
    this.input = new TerminalInput(this);
    this.keyBar = new MobileKeyBar({
      getSettings: () => this.settings,
      isSelected: () => this.slots.selected === this,
      isKeyboardOpen: () => this._keyboardVisible(),
      context: id => {
        this.input.stopRepeat();
        this.input.clearWord();
        // Find owns its own keyboard. Only its local controls can run here.
        const find = this.panes.get(this.focusedBlockId)?.findBarEl;
        if (find && document.activeElement === find._input && (id === "esc" || id === "kb-toggle")) {
          return { field: find._input, epoch: this._inputEpoch,
            fieldAction: id === "esc" ? find._escape : () => find._input.blur() };
        }
        return this._inputContext();
      },
      valid: ctx => ctx?.field
        ? this.active && !this.slotClosed && ctx.field === document.activeElement && ctx.epoch === this._inputEpoch
        : this._validInput(ctx),
      send: key => key.text ? this._sendLiteral(key.text) : this._sendVirtualKey(key),
      paste: () => this._pasteFromClipboard(),
      palette: () => this._openCommandPalette(),
      toggle: () => this._toggleKeyboard(),
      restore: ctx => {
        if (ctx.typing && document.activeElement !== this.imeEl) this._showKeyboard();
      },
      onVisibility: show => this.rootEl.classList.toggle("has-keybar", show),
    });
    setChildren(this.rootEl, this.toolbarEl, this.bodyEl, this.keyBar.el, this.floatTrayEl, this.imeEl, this.toastHostEl);
    setChildren(this.container, this.rootEl);
    this.imeEl.addEventListener("paste", ev => {
      ev.preventDefault();
      const text = ev.clipboardData?.getData("text/plain") || "";
      const ctx = this._inputContext();
      if (text && ctx && !ctx.copy) {
        this.input.clearWord();
        this._pasteIntoBlock(ctx.pane.blockId, text);
      }
    });
  }

  get focusedBlockId() { return this._focusedBlockId; }
  set focusedBlockId(id) {
    if (id !== this._focusedBlockId) this._resetInput();
    this._focusedBlockId = id;
  }

  _resetInput() {
    this._inputEpoch++;
    this.input?.reset();
    this.keyBar?.cancel();
    this.keyBar?.resetModifiers();
  }

  _inputContext() {
    const target = document.activeElement;
    if (!this.active || this.slotClosed || this.slots.selected !== this || !this.wasm || document.hidden ||
        this.modals.isOpen() || this.palette.isOpen() || this.ctxMenu.isOpen() || this.inlineRenameWindowId ||
        (target && target !== this.imeEl && (target.isContentEditable || target.matches("input,textarea,select,[role=textbox]")))) return null;
    const pane = this.panes.get(this.focusedBlockId);
    if (!pane?.mounted) return null;
    return { pane, gen: this.connGen, epoch: this._inputEpoch, copy: this._isCopyMode(pane),
      typing: target === this.imeEl, session: this.activeSessionId, win: this.activeWindowId };
  }

  _validInput(ctx) {
    const now = ctx && this._inputContext();
    return Boolean(now && ctx.epoch === now.epoch && ctx.pane === now.pane && ctx.gen === now.gen &&
      ctx.copy === now.copy && ctx.session === now.session && ctx.win === now.win);
  }

  _showKeyboard() {
    // A programmatically focused sink may have no keyboard. Re-focus while
    // the user gesture is still on the stack, before any ownership RPC.
    if (this.keyBar.coarse && !this.keyboardOpen && document.activeElement === this.imeEl) this.imeEl.blur();
    this._keyboardWanted = true;
    this.imeEl.focus({ preventScroll: true });
    this._scheduleVisualViewportSync();
  }

  _keyboardVisible() {
    // Floating keyboards and pinch zoom may not produce a measurable inset.
    // An observed return to full height clears the intent even if focus stays.
    return this.keyboardOpen || (this._keyboardWanted && document.activeElement === this.imeEl);
  }

  _toggleKeyboard() {
    if (!this._keyboardVisible()) return this._showKeyboard();
    this._keyboardWanted = false;
    this._resetInput();
    this.rootEl.focus({ preventScroll: true }); // retain hardware keyboard routing
  }

  _restoreTerminalFocus() {
    if (this.slotClosed || !this.active || this.slots.selected !== this || this.modals.isOpen() || this.palette.isOpen() || this.inlineRenameWindowId) return;
    if (!this.keyBar.coarse || this._keyboardWanted) this.imeEl.focus({ preventScroll: true });
    else this.rootEl.focus({ preventScroll: true });
  }

  _scheduleVisualViewportSync() {
    if (this.slotClosed || this._vvRaf) return;
    this._vvRaf = requestAnimationFrame(() => {
      this._vvRaf = 0;
      if (!this.slotClosed) this._syncVisualViewport();
    });
  }

  _syncVisualViewport() {
    const vv = window.visualViewport;
    const scale = vv?.scale || 1;
    const focused = document.activeElement;
    const editing = this.rootEl.contains(focused) &&
      (focused.isContentEditable || focused.matches("textarea,input,[role=textbox]"));
    const shrink = window.innerHeight - (vv?.height ?? window.innerHeight);
    const reserve = focused === this.imeEl && this._keyboardWanted
      ? Math.min(this.settings.floatingKeyboardHeight || 0, window.innerHeight * 0.65) : 0;
    const open = this.slots.selected === this && this.active && !this.slotClosed && scale <= 1.05 &&
      (shrink > 100 || (editing && shrink >= 24) || reserve > 0);
    const top = open ? Math.max(0, Math.round(vv?.offsetTop || 0)) : 0;
    const height = Math.floor(open ? Math.min(vv?.height ?? window.innerHeight, window.innerHeight - reserve) : window.innerHeight);
    const changed = this.keyboardOpen !== open || this._lastVvH !== height || this._lastVvTop !== top;
    if (this.keyboardOpen && !open && scale <= 1.05 && focused === this.imeEl) this._keyboardWanted = false;
    this.keyboardOpen = open;
    this._lastVvH = height;
    this._lastVvTop = top;
    this.rootEl.classList.toggle("is-kb-open", open);
    this.rootEl.classList.toggle("is-kb-short", open && height < 520);
    this.rootEl.classList.toggle("is-kb-landscape", open && height < 360);
    if (this.slots.selected === this) this.onViewportChange?.({ height, offsetTop: top, scale, keyboardOpen: open });
    const style = this.rootEl.style;
    if (!this.onViewportChange && this.slots.items.length > 1) {
      Object.assign(style, { position: "", top: "", left: "", width: "", height: "", flex: "" });
      if (this.slots.selected === this) this.slots.frame.style.maxHeight = open ? height + "px" : "";
    } else if (!this.onViewportChange) {
      const bounds = this.container.getBoundingClientRect();
      const y = Math.max(top, bounds.top);
      Object.assign(style, {
        position: open ? "fixed" : "", top: open ? y + "px" : "",
        left: open ? bounds.left + "px" : "", width: open ? bounds.width + "px" : "",
        height: open ? Math.max(0, top + height - y) + "px" : "", flex: open ? "0 0 auto" : "",
      });
    }
    // Cap growth even if the embedding host uses flex: 1 1 auto.
    style.maxHeight = open ? Math.max(0, Math.floor(top + height - this.rootEl.getBoundingClientRect().top)) + "px" : "";
    this.keyBar.syncVisibility();
    if (changed && !open && this.slots.selected === this) {
      for (const slot of this.slots.items) if (slot !== this) slot._scheduleFit();
    }
    if (changed && this.active && !this.slotClosed) {
      if (open && focused === this.imeEl) this._revealAfterFit = this.focusedBlockId;
      this._scheduleFit();
    }
  }

  _sendLiteral(text) {
    // Custom shortcuts are literal. Applying Ctrl to "make" would submit a Return.
    const ctx = this._inputContext();
    if (!ctx || ctx.copy || containsControlChars(text)) return;
    this.input.clearWord();
    this._sendPtyInput(ctx.pane.blockId, text);
  }

  _sendText(text) {
    if (!text) return;
    const ctx = this._inputContext();
    if (!ctx) return;
    this.input.clearWord();
    if (containsControlChars(text)) {
      if (!ctx.copy) this._pasteIntoBlock(ctx.pane.blockId, text);
      return;
    }
    if (ctx.copy) {
      if (Array.from(text).length === 1) this._sendVirtualKey({ key: text });
      return;
    }
    if (!this.keyBar.hasModifiers()) {
      this._sendPtyInput(ctx.pane.blockId, text);
      return;
    }
    for (const key of text) {
      if (!this._validInput(ctx)) break;
      if (!this._sendVirtualKey({ key })) {
        this._toast("No terminal shortcut for this character", "warn");
        break;
      }
    }
  }

  _sendVirtualKey(ev) {
    const ctx = this._inputContext();
    if (!ctx || !ev.key || ["Control", "Shift", "Meta", "Alt", "Unidentified", "Dead"].includes(ev.key)) return false;
    const { pane } = ctx;
    const mods = ev.shortcut ? {} : this.keyBar.mods;
    const key = mods.shift && /^[a-z]$/.test(ev.key) ? ev.key.toUpperCase() : ev.key;
    const ctrlKey = Boolean(ev.ctrlKey || mods.ctrl);
    if (ctx.copy) {
      this.input.clearWord();
      this.keyBar.resetModifiers(true);
      const act = this.wasm.copyModeKey(pane.handle, key, ctrlKey);
      this._updateCopyChip(pane);
      if (pane.panOverflowY || pane.panOverflowX) {
        this._followForeignPaneCursor(pane, { revealCursor: true });
      }
      pane.dirty = true;
      if (act === COPY_ACT_YANK) {
        this._resetInput();
        const yanked = this.wasm.takeCopyYank(pane.handle);
        if (yanked) {
          this._writeClipboard(yanked);
          this._toast(`Yanked ${yanked.length} chars`, "info");
        }
      } else if (act === COPY_ACT_SEARCH_FWD || act === COPY_ACT_SEARCH_BWD) {
        this._openFindBar(pane.blockId, { copySearch: true, forward: act === COPY_ACT_SEARCH_FWD });
      } else if (act === COPY_ACT_EXITED) {
        this._resetInput();
      }
      return true;
    }
    const cm = this.wasm.cursorAndModes(pane.handle);
    const seq = encodeKeyEvent({
      key, ctrlKey, altKey: Boolean(ev.altKey || mods.alt), shiftKey: Boolean(ev.shiftKey || mods.shift),
      metaKey: ev.metaKey, isComposing: ev.isComposing, keyCode: ev.keyCode,
      getModifierState: name => ev.getModifierState?.(name),
    }, { appCursor: (cm.modes & MODE_APP_CURSOR) !== 0 });
    if (seq === null) return false;
    this.input.clearWord();
    if (this._sendPtyInput(pane.blockId, seq)) this.keyBar.resetModifiers(true);
    else this.input.stopRepeat();
    return true;
  }

  _paintFocus() {
    const focused = this.active && this.windowFocused && this.slots.selected === this;
    this.rootEl.classList.toggle("has-focus", focused);
    const pane = this.panes.get(this.focusedBlockId);
    if (pane) {
      pane.renderer?.invalidate?.();
      pane.dirty = true;
    }
  }

  _bindGlobalEvents() {
    this._onKeyDown = (ev) => this._handleGlobalKeyDown(ev);
    this._onMouseUp = (ev) => {
      if (!this.active || this.slots.selected !== this) return;
      if (ev.button === 3) {
        ev.preventDefault();
        this._navigateHistory(-1);
      } else if (ev.button === 4) {
        ev.preventDefault();
        this._navigateHistory(1);
      }
    };
    this._scheduleFit = () => {
      if (!this.active || this.slotClosed || this._resizeRaf) return;
      this._resizeRaf = requestAnimationFrame(() => {
        this._resizeRaf = 0;
        if (!this.active || this.slotClosed) return;
        this.fitAllVisiblePanes();
        this._revealTab();
        const pane = this.panes.get(this._revealAfterFit);
        this._revealAfterFit = null;
        if (pane?.mounted && pane.blockId === this.focusedBlockId && !this._isCopyMode(pane)) {
          this.wasm.scrollToBottom(pane.handle);
          this._followForeignPaneCursor(pane, { revealCursor: true });
          pane.dirty = true;
        }
      });
    };
    this._onVisualViewportChange = () => {
      this._scheduleVisualViewportSync();
      this._scheduleFit();
      clearTimeout(this._settleTimer);
      this._settleTimer = setTimeout(() => this._scheduleVisualViewportSync(), 350);
    };
    this._onFocusChange = ev => {
      if (ev.type === "focusin" && ev.target !== this.imeEl && !this.keyBar.el.contains(ev.target)) this._resetInput();
      if (ev.type === "focusout" && ev.target === this.imeEl) {
        this.input.stopRepeat();
        // iOS Done can blur before the viewport expands. Ignore transitions
        // into app overlays and preserve intent across host deactivation.
        if (this.active && !document.hidden && !ev.relatedTarget &&
            !this.modals.isOpen() && !this.palette.isOpen() && !this.ctxMenu.isOpen()) {
          this._keyboardWanted = false;
        }
      }
      this._onVisualViewportChange();
    };
    this._onKeyUp = ev => {
      if (this.input.held === (ev.code || ev.key)) this.input.stopRepeat();
    };
    this._onFocusLoss = () => {
      this.windowFocused = false;
      this._resetInput();
      this._paintFocus();
      if (this.ctxMenu.isOpen()) {
        this.ctxMenu.close();
        this._resumeAfterMenu = true;
      }
    };
    this._onFocusGain = () => {
      this.windowFocused = document.hasFocus() && !document.hidden;
      this._paintFocus();
      if (!this.windowFocused || this.slots.selected !== this || !this.active) return;
      if (this._resumeAfterMenu && !this.modals.isOpen() && !this.palette.isOpen() && !this.inlineRenameWindowId) {
        this._restoreTerminalFocus();
      }
      this._resumeAfterMenu = false;
      if (this.settings.keepKeyboardOpen && this._keyboardWanted &&
          (document.activeElement === this.imeEl || document.activeElement === document.body)) this._showKeyboard();
    };
    this._onVisibility = () => {
      if (document.hidden) this._onFocusLoss();
      else this._onFocusGain();
      this._onVisualViewportChange();
    };
    window.addEventListener("blur", this._onFocusLoss);
    window.addEventListener("focus", this._onFocusGain);
    document.addEventListener("visibilitychange", this._onVisibility);
    document.addEventListener("focusin", this._onFocusChange);
    document.addEventListener("focusout", this._onFocusChange);
    window.addEventListener("keyup", this._onKeyUp, true);
    window.addEventListener("orientationchange", this._onVisualViewportChange);
    window.addEventListener("keydown", this._onKeyDown, true);
    window.addEventListener("mouseup", this._onMouseUp);
    window.addEventListener("resize", this._onVisualViewportChange);
    this._scheduleVisualViewportSync();
    if (typeof window !== "undefined" && window.visualViewport) {
      window.visualViewport.addEventListener("resize", this._onVisualViewportChange);
      window.visualViewport.addEventListener("scroll", this._onVisualViewportChange);
    }

    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver(this._scheduleFit);
      this.resizeObserver.observe(this.stageEl);
      this.resizeObserver.observe(this.rootEl);
    }
  }

  async _init() {
    try {
      this.wasm = await loadRexRuneWasm(this.wasmUrl);
    } catch (err) {
      this._toast(`Failed to load Rust WASM engine: ${err.message}`, "crit");
      this.connState = "error";
      this.connDetail = err.message;
      this._renderChrome();
      return;
    }
    if (this.slotClosed) return;

    this._startRenderLoop();
    this._wireTransport();
    await this.loadTargets({ autoConnect: true });
  }

  _isOperatorMutationRpc(desc) {
    if (!desc?.method) return false;
    if (OPERATOR_MUTATION_RPCS.has(desc.method)) return true;
    if (desc.method === "block.event") {
      return desc.payload?.event?.type === "paste" || desc.payload?.event?.type === "focus";
    }
    if (desc.method === "block.method") {
      return desc.payload?.method === "write" || desc.payload?.method === "clear" || desc.payload?.method === "reset";
    }
    return false;
  }

  _rpc(desc, timeoutMs) {
    if (this.slotClosed || !desc || !this.transport) return Promise.resolve(null);
    if (this._isOperatorMutationRpc(desc)) {
      this._markOperatorActivity();
    }
    return this.transport.rpc(desc.method, desc.payload, timeoutMs);
  }

  _markOperatorActivity() {
    this.lastOperatorActivityAt = Date.now();
    this.idleReauthCycles = 0;
  }

  _clearReauthInputState({ warnIfDropped = false } = {}) {
    if (warnIfDropped && this.reauthInputQueue.size > 0) {
      let hadQueued = false;
      for (const entry of this.reauthInputQueue.values()) {
        if (entry.chunks.length > 0) { hadQueued = true; break; }
      }
      if (hadQueued) {
        this._toast("Buffered keystrokes during reconnect were discarded — check prompt before continuing", "warn");
      }
    }
    this.reauthBufferable.clear();
    this.reauthPoisoned.clear();
    this.reauthWarnedBlocks.clear();
    this.reauthInputQueue.clear();
  }

  _poisonReauthBuffer(blockId) {
    // Once ANY input for a pane is refused during a 4401 refresh (paste, overflow, or TTL expiry),
    // discard the pane's entire buffered queue AND refuse all further input (including Enter!)
    // until block.hydrated completes so a truncated command can NEVER execute!
    this.reauthBufferable.delete(blockId);
    this.reauthPoisoned.add(blockId);
    this.reauthInputQueue.delete(blockId);
    if (!this.reauthWarnedBlocks.has(blockId)) {
      this.reauthWarnedBlocks.add(blockId);
      this._toast("Buffered keystrokes during reconnect were discarded — check prompt before continuing", "warn");
    }
  }

  _isReauthBuffering(blockId) {
    return Boolean(
      blockId &&
      (this.reauthBufferable.has(blockId) || this.reauthInputQueue.has(blockId) || this.reauthPoisoned.has(blockId)),
    );
  }

  _allowReauthReconnect() {
    const idleMs = Date.now() - this.lastOperatorActivityAt;
    this.idleReauthCycles += 1;
    if (idleMs >= this.maxIdleReconnectMs || this.idleReauthCycles >= this.maxIdleReauthCycles) {
      this._clearReauthInputState({ warnIfDropped: true });
      return false;
    }
    // Preserve short bursts of operator keystrokes typed during the brief 4401 refresh window.
    this.reauthBufferable.clear();
    this.reauthPoisoned.clear();
    this.reauthWarnedBlocks.clear();
    this.reauthInputQueue.clear();
    for (const [bid, pane] of this.panes.entries()) {
      if (pane.mounted && !pane.hydrating && (!this.gatewayManagedHydration || pane.hydrated) && !this.failedBlocks.has(bid)) {
        // If an async clipboard read was already in-flight when 4401 arrived, poison this pane
        // immediately so neither a rejected read nor a post-hydration read can let Enter replay!
        if ((this.pendingClipboardReads.get(bid) || 0) > 0) {
          this._poisonReauthBuffer(bid);
        } else {
          this.reauthBufferable.add(bid);
        }
      }
    }
    return true;
  }

  _bufferReauthInput(blockId, data) {
    if (this.reauthPoisoned.has(blockId)) return false;
    const bytes = this._utf8Enc.encode(String(data)).length;
    const now = Date.now();
    let entry = this.reauthInputQueue.get(blockId);
    if (!entry) {
      entry = { chunks: [], bytes: 0, createdAt: now };
      this.reauthInputQueue.set(blockId, entry);
    }
    if (now - entry.createdAt > 5000 || entry.bytes + bytes > 1024) {
      this._poisonReauthBuffer(blockId);
      return false;
    }
    entry.chunks.push(String(data));
    entry.bytes += bytes;
    return true;
  }

  _flushReauthInput(blockId) {
    this.reauthBufferable.delete(blockId);
    const wasPoisoned = this.reauthPoisoned.delete(blockId);
    const alreadyWarned = this.reauthWarnedBlocks.has(blockId);
    this.reauthWarnedBlocks.delete(blockId);
    const entry = this.reauthInputQueue.get(blockId);
    this.reauthInputQueue.delete(blockId);
    if (wasPoisoned || !entry) return;
    const pane = this.panes.get(blockId);
    const expired = Date.now() - entry.createdAt > 5000;
    // Revalidate live pane readiness (including Copy Mode!) immediately before buffered dispatch.
    if (expired || this.connState !== "connected" || !this.transport || !this._isPaneReadyForInput(pane)) {
      if (!alreadyWarned && entry.chunks.length > 0) {
        this._toast("Buffered keystrokes during reconnect were discarded — check prompt before continuing", "warn");
      }
      return;
    }
    if (entry.chunks.length > 0) {
      this.transport.sendInput(blockId, entry.chunks.join(""));
    }
  }

  _emitState() {
    if (!this.slotClosed && this.slots.selected === this) {
      this.onStateChange?.({ state: this.connState, detail: this.connDetail, targetId: this.selectedTargetId, slotId: this.slotId });
    }
  }

  _wireTransport() {
    if (!this.transport) return;
    this.transport.setHandlers({
      shouldReauthProbe: () => this._allowReauthReconnect(),
      onState: (st, detail, meta = {}) => {
        this.connState = st;
        this.connDetail = detail || "";
        if (st !== "connected") {
          this._resetInput();
          this._expirePasteModal(null);
        }
        this._emitState();
        this._scheduleChromeRender();
        if (st === "reconnecting" && !this.slotClosed) {
          if (meta?.deferReconnect) {
            clearTimeout(this.reconnectTimer);
          } else if (meta?.immediate) {
            clearTimeout(this.reconnectTimer);
            this.reconnectAttempt = 0;
            this.reconnectTimer = setTimeout(() => {
              if (!this.slotClosed && this.connState === "reconnecting" && this.selectedTargetId) {
                this.transport.connect(this.selectedTargetId);
              }
            }, 0);
          } else {
            this._clearReauthInputState({ warnIfDropped: true });
            this._scheduleReconnect();
          }
        } else if (st === "auth_expired" || st === "idle_disconnected" || st === "disconnected" || st === "error") {
          clearTimeout(this.reconnectTimer);
          this._clearReauthInputState({ warnIfDropped: true });
        }
      },
      onReady: async (info) => {
        this._resetInput();
        const gen = ++this.connGen;
        this.reconnectAttempt = 0;
        this.myClientId = info.client_id || null;
        this.gatewayManagedHydration = Boolean(info.gatewayManagedHydration);
        this.serverInfo = {
          serverVersion: sanitizeDisplayText(info.server_version, ""),
          apiRevision: Number.isFinite(Number(info.api_revision)) ? Number(info.api_revision) : 0,
        };
        // On connect/reconnect, clear stale hydration, inflight view counters, and progress/activity state (S3-R6-P3-5 / S4-R5-P1-03).
        this._lastSubSig = "";
        this._lastSubSessionId = null;
        this.subscribedBlockIds.clear();
        this.inflightViewSessions.clear();
        this.attachedSessions.clear();
        this.pendingProgramStatusSync.clear();
        this.syncedStatusBlocks.clear();
        this.activity.clearAll();
        for (const pane of this.panes.values()) {
          pane.hydrated = false;
          pane.hydrating = false;
          if (this.wasm) this.wasm.reset(pane.handle);
          pane.dirty = true;
        }
        await this._bootstrapSessions(gen);
        if (gen !== this.connGen || this.slotClosed) return;
        this.fitAllVisiblePanes(true);
      },
      onEvent: (eventName, payload) => this._handleRexEvent(eventName, payload),
      onBlockLifecycle: (msg) => this._handleBlockLifecycle(msg),
      onOutput: (blockId, bytes) => this._handlePtyOutput(blockId, bytes),
      onError: (msg) => {
        if (msg?.block_id) {
          this.failedBlocks.set(msg.block_id, sanitizeDisplayText(msg.message || msg.error, "Stream error"));
          this._updatePaneHeaders();
        } else if (msg?.message) {
          this._toast(sanitizeDisplayText(msg.message, "Transport error"), "warn");
        }
      },
    });
  }

  _findBlockMeta(blockId) {
    if (!blockId) return null;
    for (const view of this.views.values()) {
      for (const w of getSessionWindows(view)) {
        const meta = collectWindowBlocks(w).find((b) => b.block_id === blockId);
        if (meta) return meta;
      }
    }
    return null;
  }

  _canResizeBlock(blockId) {
    const meta = this._findBlockMeta(blockId);
    if (!meta?.owner) return true;
    // Fail closed when a pane has an explicit owner and our client_id is not yet known!
    if (!this.myClientId) return false;
    return meta.owner === this.myClientId;
  }

  _isPaneReadyForInput(pane) {
    return Boolean(
      pane &&
      pane.mounted &&
      !pane.hydrating &&
      (!this.gatewayManagedHydration || pane.hydrated) &&
      !this._isCopyMode(pane),
    );
  }

  _expirePasteModal(blockId) {
    if (this._activePasteModalBlockId && (!blockId || this._activePasteModalBlockId === blockId)) {
      const expiredId = this._activePasteModalBlockId;
      this._activePasteModalBlockId = null;
      if (this.modals.isOpen()) this.modals.close();
      if (this._isReauthBuffering(expiredId)) {
        this._poisonReauthBuffer(expiredId);
      }
    }
  }

  _setViewportScroll(pane, left, top) {
    const vp = pane?.viewportEl;
    if (!vp) return;
    const maxX = Math.max(0, vp.scrollWidth - vp.clientWidth);
    const maxY = Math.max(0, vp.scrollHeight - vp.clientHeight);
    const nextL = Math.max(0, Math.min(maxX, Math.round(left)));
    const nextT = Math.max(0, Math.min(maxY, Math.round(top)));
    if (vp.scrollLeft !== nextL) vp.scrollLeft = nextL;
    if (vp.scrollTop !== nextT) {
      pane._progScrollTop = nextT;
      vp.scrollTop = nextT;
    }
    pane._lastScrollTop = vp.scrollTop;
    pane.savedPanX = vp.scrollLeft;
    pane.savedPanY = vp.scrollTop;
    if (pane.renderer?.setPanOffset?.(vp.scrollLeft, vp.scrollTop)) {
      if (pane.linkTipEl && !pane.linkTipEl.hidden) pane.linkTipEl.hidden = true;
      pane.dirty = true;
    }
  }

  _followForeignPaneCursor(pane, { revealCursor = false, snapBottom = false } = {}) {
    if (!pane || !pane.mounted || !pane.renderer || !this.wasm) return;
    if (!pane.panOverflowY && !pane.panOverflowX) return;
    const vp = pane.viewportEl;
    if (!vp) return;
    const maxY = Math.max(0, vp.scrollHeight - vp.clientHeight);
    const maxX = Math.max(0, vp.scrollWidth - vp.clientWidth);
    if (maxY <= 0 && maxX <= 0) return;

    const ch = pane.renderer.cellCssH || 16;
    const cw = pane.renderer.cellCssW || 8;
    const tol = Math.max(24, ch * 1.5);

    // Reconcile native scrollbar/touch movement that occurred before the async `scroll` event fired.
    if (Math.abs(vp.scrollTop - pane._lastScrollTop) >= 1) {
      pane._progScrollTop = -1;
      pane._lastScrollTop = vp.scrollTop;
      pane.savedPanY = vp.scrollTop;
      pane.savedPanX = vp.scrollLeft;
      pane.panFollowBottom = maxY <= 0 || (maxY - vp.scrollTop) <= tol;
    }

    const cm = this.wasm.cursorAndModes(pane.handle);
    const copyMode = Boolean(cm.copyModeActive);
    const cursorVisible = copyMode || (cm.modes & MODE_CURSOR_VISIBLE) !== 0;
    const pad = pane.renderer.paddingPx ?? 8;
    const cursorXMoved = cm.x !== pane._lastCursorX;
    pane._lastCursorX = cm.x;

    let targetY = vp.scrollTop;
    let targetX = vp.scrollLeft;

    if (copyMode) {
      if (maxY > 0 && revealCursor) {
        const cursorTop = pad + cm.y * ch;
        const cursorBottom = pad + (cm.y + 2) * ch;
        if (cursorBottom > vp.scrollTop + vp.clientHeight) {
          targetY = Math.min(maxY, cursorBottom - vp.clientHeight);
        } else if (cursorTop < vp.scrollTop) {
          targetY = Math.max(0, cursorTop - pad);
        }
      }
      if (maxX > 0 && revealCursor) {
        const cursorLeft = pad + cm.x * cw;
        const cursorRight = pad + (cm.x + 2) * cw;
        if (cursorRight > vp.scrollLeft + vp.clientWidth) {
          targetX = Math.min(maxX, cursorRight - vp.clientWidth);
        } else if (cursorLeft < vp.scrollLeft) {
          targetX = Math.max(0, cursorLeft - pad);
        }
      }
      pane.panFollowBottom = maxY <= 0 || (maxY - targetY) <= tol;
    } else {
      if (maxY > 0 && (snapBottom || pane.panFollowBottom || revealCursor)) {
        if (snapBottom || (!cursorVisible && (pane.panFollowBottom || revealCursor))) {
          // Full-screen TUI apps often hide the VT cursor while drawing their bottom prompt bar;
          // keep the bottom of the remote screen visible while auto-following or typing.
          targetY = maxY;
        } else if (cursorVisible) {
          const cursorTop = pad + cm.y * ch;
          const cursorBottom = pad + (cm.y + 2) * ch;
          if (pane.panFollowBottom && cm.y >= Math.max(0, pane.rows - 6) && cursorTop >= maxY) {
            targetY = maxY;
          } else if (cursorBottom > vp.scrollTop + vp.clientHeight) {
            targetY = Math.min(maxY, cursorBottom - vp.clientHeight);
          } else if (cursorTop < vp.scrollTop) {
            targetY = Math.max(0, cursorTop - pad);
          }
        }
      }

      if (maxX > 0 && cursorVisible && (revealCursor || (pane.panFollowBottom && cursorXMoved))) {
        const cursorLeft = pad + cm.x * cw;
        const cursorRight = pad + (cm.x + 2) * cw;
        if (cursorRight > vp.scrollLeft + vp.clientWidth) {
          targetX = Math.min(maxX, cursorRight - vp.clientWidth);
        } else if (cursorLeft < vp.scrollLeft) {
          targetX = Math.max(0, cursorLeft - pad);
        }
      }
    }

    if (Math.abs(targetY - vp.scrollTop) >= 1 || Math.abs(targetX - vp.scrollLeft) >= 1) {
      this._setViewportScroll(pane, targetX, targetY);
    } else if (pane.renderer.setPanOffset(vp.scrollLeft, vp.scrollTop)) {
      if (pane.linkTipEl && !pane.linkTipEl.hidden) pane.linkTipEl.hidden = true;
      pane.dirty = true;
    }
  }

  _resetPanePan(pane) {
    const vp = pane?.viewportEl;
    const sp = pane?.spacerEl;
    if (vp) {
      vp.classList.remove("is-pannable");
      vp.scrollLeft = 0;
      vp.scrollTop = 0;
    }
    if (sp) {
      sp.style.width = "";
      sp.style.height = "";
    }
    if (pane?.canvas) {
      pane.canvas.style.width = "";
      pane.canvas.style.height = "";
    }
    if (pane) {
      pane.panOverflowX = false;
      pane.panOverflowY = false;
      pane.panFollowBottom = true;
      pane._progScrollTop = -1;
      pane._lastScrollTop = 0;
      pane.savedPanX = 0;
      pane.savedPanY = 0;
      pane._restorePan = false;
      pane.renderer?.setPanOffset?.(0, 0);
    }
  }

  _syncForeignPaneViewport(pane, { revealCursor = false, snapBottom = false } = {}) {
    if (!pane || !pane.mounted || !pane.renderer) return;
    const rect = pane.canvasWrap.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;

    // Refresh DPR metrics BEFORE computing grid CSS footprint so DPR/zoom changes take effect
    // on the very first fit pass.
    try {
      pane.renderer.syncDpr?.();
    } catch {
      this._fallbackPaneToCanvas2D(pane);
      return;
    }

    const grid = pane.renderer.getGridCssSize
      ? pane.renderer.getGridCssSize(pane.cols, pane.rows)
      : {
          width: Math.ceil(Math.min(1000, Math.max(1, pane.cols)) * (pane.renderer.cellCssW || 8) + (pane.renderer.paddingPx ?? 8) * 2),
          height: Math.ceil(Math.min(500, Math.max(1, pane.rows)) * (pane.renderer.cellCssH || 16) + (pane.renderer.paddingPx ?? 8) * 2),
        };
    const overflowX = grid.width > rect.width + 1;
    const overflowY = grid.height > rect.height + 1;
    const vp = pane.viewportEl;
    const sp = pane.spacerEl;

    if ((overflowX || overflowY) && vp && sp) {
      // Collapse stale inline canvas dimensions BEFORE measuring scrollbars so shrinking a
      // panned window never triggers temporary phantom scrollbars.
      pane.canvas.style.width = "0px";
      pane.canvas.style.height = "0px";
      vp.classList.add("is-pannable");
      sp.style.width = overflowX ? `${grid.width}px` : "100%";
      sp.style.height = overflowY ? `${grid.height}px` : "100%";
      // Re-measure after adding scrollbars so scrollbar thickness never creates phantom scrollbars
      // on the non-overflowing axis nor hides borderline rightmost/bottommost cells.
      const effOverflowX = overflowX || grid.width > (vp.clientWidth || rect.width) + 1;
      const effOverflowY = overflowY || grid.height > (vp.clientHeight || rect.height) + 1;
      sp.style.width = effOverflowX ? `${grid.width}px` : "100%";
      sp.style.height = effOverflowY ? `${grid.height}px` : "100%";
      pane.panOverflowX = effOverflowX;
      pane.panOverflowY = effOverflowY;
      const viewW = Math.max(20, vp.clientWidth || Math.floor(rect.width));
      const viewH = Math.max(20, vp.clientHeight || Math.floor(rect.height));
      pane.canvas.style.width = `${viewW}px`;
      pane.canvas.style.height = `${viewH}px`;
      try {
        pane.renderer.resizeCanvas(viewW, viewH, pane.cols, pane.rows);
      } catch {
        this._fallbackPaneToCanvas2D(pane);
        return;
      }
      if (pane._restorePan) {
        pane._restorePan = false;
        // DOM re-attach resets vp.scrollTop to 0; restore the saved offset and sync _lastScrollTop
        // BEFORE _followForeignPaneCursor runs so it is never mistaken for a user scroll-up.
        pane._lastScrollTop = vp.scrollTop;
        this._setViewportScroll(pane, pane.savedPanX, pane.savedPanY);
      }
      this._followForeignPaneCursor(pane, { revealCursor, snapBottom });
      pane.renderer?.setPanOffset?.(vp.scrollLeft, vp.scrollTop);
    } else {
      this._resetPanePan(pane);
      try {
        pane.renderer.resizeCanvas(rect.width, rect.height, pane.cols, pane.rows);
      } catch {
        this._fallbackPaneToCanvas2D(pane);
        return;
      }
    }
    pane.dirty = true;
  }

  _recordRemoteGeometry(pane, cols, rows) {
    const clampedCols = Math.max(2, Math.min(1000, Math.floor(cols)));
    const clampedRows = Math.max(1, Math.min(500, Math.floor(rows)));
    pane._geomGen = (pane._geomGen || 0) + 1;
    pane._pendingResizeSig = "";
    pane.remoteCols = clampedCols;
    pane.remoteRows = clampedRows;
    return { cols: clampedCols, rows: clampedRows };
  }

  _applyRemoteGeometry(pane, cols, rows) {
    if (!pane || !this.wasm || !(cols >= 2) || !(rows >= 1)) return;
    const { cols: clampedCols, rows: clampedRows } = this._recordRemoteGeometry(pane, cols, rows);
    if (pane.cols !== clampedCols || pane.rows !== clampedRows) {
      this.wasm.resize(pane.handle, clampedCols, clampedRows);
      pane.cols = clampedCols;
      pane.rows = clampedRows;
    }
    if (pane.mounted && pane.renderer) {
      this._syncForeignPaneViewport(pane);
    }
    pane.dirty = true;
  }

  _handleBlockLifecycle(msg) {
    const bid = msg?.block_id;
    if (!bid) return;
    // Strict subscription generation validation (R4-P2-01):
    // reject null, string, non-integer, or mismatched sub_gen, AND require sub_gen whenever expectedGen > 1
    // (except gateway-level `block.write_error` rejections which do not always carry a `sub_gen`).
    const expectedGen = this.subGens.get(bid) || 1;
    if (msg.sub_gen === undefined) {
      if (expectedGen > 1 && msg.type !== "block.write_error") return;
    } else if (typeof msg.sub_gen !== "number" || !Number.isInteger(msg.sub_gen) || msg.sub_gen !== expectedGen) {
      return;
    }

    if (msg.type === "block.hydrating") {
      this._expirePasteModal(bid);
      let pane = this.panes.get(bid);
      if (!pane && this.wasm && this._isKnownBlock(bid)) pane = this._createPaneRecord(bid);
      if (pane && this.wasm) {
        pane.hydrating = true;
        pane.hydrated = false;
        this.wasm.reset(pane.handle);
        const cols = Number(msg.cols || msg.columns || 0);
        const rows = Number(msg.rows || 0);
        if (cols >= 2 && rows >= 1) {
          this._applyRemoteGeometry(pane, cols, rows);
        }
        pane.dirty = true;
      }
      this.failedBlocks.delete(bid);
    } else if (msg.type === "block.geometry") {
      const pane = this.panes.get(bid);
      const cols = Number(msg.cols || msg.columns || 0);
      const rows = Number(msg.rows || 0);
      if (pane && cols >= 2 && rows >= 1) {
        if (!this._canResizeBlock(bid) || pane.hydrating) {
          this._applyRemoteGeometry(pane, cols, rows);
        } else {
          this._recordRemoteGeometry(pane, cols, rows);
        }
      }
    } else if (msg.type === "block.apc") {
      const apc = msg.apc;
      if (apc?.type === "resize") {
        const cols = Number(apc.cols || apc.columns || 0);
        const rows = Number(apc.rows || 0);
        const pane = this.panes.get(bid);
        if (pane && cols >= 2 && rows >= 1) {
          if (!this._canResizeBlock(bid) || pane.hydrating) {
            this._applyRemoteGeometry(pane, cols, rows);
          } else {
            this._recordRemoteGeometry(pane, cols, rows);
          }
        }
      } else if (apc?.type === "child_exited") {
        const code = Number(apc.exit_code ?? 0);
        const st = code === 0 ? "done" : "error";
        this.activity.setBlockRecord(bid, "_exit", { state: st, label: code === 0 ? "Exited 0" : `Exit ${code}` });
        this._updatePaneHeaders();
        this._scheduleChromeRender();
      }
    } else if (msg.type === "block.hydrated" || msg.type === "block.resynced") {
      const pane = this.panes.get(bid);
      if (pane) {
        const cols = Number(msg.cols || msg.columns || 0);
        const rows = Number(msg.rows || 0);
        if (cols >= 2 && rows >= 1) {
          this._recordRemoteGeometry(pane, cols, rows);
        }
        pane.hydrating = false;
        pane.hydrated = true;
        pane._warnedNotReady = false;
        pane.dirty = true;
        this._flushReauthInput(bid);
        if (pane.mounted) this.fitAllVisiblePanes();
      }
      if (msg.truncated === true) {
        this._toast("Scrollback trimmed to latest snapshot", "info");
      }
      if (msg.approximate_boundary === true) {
        this._toast("Output raced snapshot — reconnect stream if lines duplicated", "info");
      }
      this.failedBlocks.delete(bid);
      this._updatePaneHeaders();
    } else if (msg.type === "block.write_error") {
      if (msg.code === "stream_closed" || msg.code === "write_queue_closed") {
        this.failedBlocks.set(bid, sanitizeDisplayText(msg.message || msg.code, "Stream closed"));
        this._updatePaneHeaders();
      }
      this._toast(sanitizeDisplayText(msg.message || msg.code, "Terminal input rejected"), "warn");
    } else if (msg.type === "block.stream_error" || msg.type === "block.stream_closed") {
      const pane = this.panes.get(bid);
      if (pane) {
        pane.hydrating = false;
        pane.hydrated = false;
      }
      this.reauthBufferable.delete(bid);
      this.reauthPoisoned.delete(bid);
      this.reauthWarnedBlocks.delete(bid);
      this.reauthInputQueue.delete(bid);
      this._expirePasteModal(bid);
      this.failedBlocks.set(
        bid,
        sanitizeDisplayText(msg.message || msg.reason || msg.code, "Stream disconnected"),
      );
      this._updatePaneHeaders();
    }
  }

  async loadTargets({ autoConnect = false } = {}) {
    if (this.slotClosed || !this.transport) return;
    try {
      const list = await this.transport.listTargets();
      if (this.slotClosed) return;
      this.targets = filterTargets(list);
      if (!this.selectedTargetId || !this.targets.some((t) => t.id === this.selectedTargetId)) {
        // A requested slot must never silently connect to a different host.
        if (this.selectedTargetId && autoConnect) throw new Error("Selected host is no longer available");
        const firstAvail = this.targets.find((t) => t.available) || this.targets[0];
        this.selectedTargetId = firstAvail ? firstAvail.id : null;
      }
      this._renderChrome();
      if (autoConnect && this.selectedTargetId) {
        this.connectTarget(this.selectedTargetId);
      }
    } catch (err) {
      if (this.slotClosed) return;
      this.connState = err?.code === "auth_expired" ? "auth_expired" : "error";
      this.connDetail = err?.message || "Failed to load targets";
      this._emitState();
      this._renderChrome();
    }
  }

  connectTarget(targetId) {
    if (this.slotClosed || !targetId || !this.transport) return;
    this._markOperatorActivity();
    this._closeSlotModals();
    this._clearReauthInputState();
    this._lastSubSig = "";
    this._lastSubSessionId = null;
    this.subscribedBlockIds.clear();
    clearTimeout(this.reconnectTimer);
    this.connGen++;
    if (targetId !== this.selectedTargetId) {
      this.pinned.clear();
      this.sidebarSelection = null;
      this.navHistory = [];
      this.navIndex = -1;
    }
    this.selectedTargetId = targetId;
    const settings = this.slots.settings;
    // Migrate the old flat list once, on the first connection.
    if (settings.mutedTabs?.length && !settings.mutedByTarget) {
      settings.mutedByTarget = { [targetId]: settings.mutedTabs };
      settings.mutedTabs = [];
      saveStoredSettings(settings);
    }
    this.activity.loadMuted(settings.mutedByTarget?.[targetId]);
    this._disposeAllPanes();
    this.failedBlocks.clear();
    this.localFloating.clear();
    this.sessionRevisions.clear();
    this.sessionEpochs.clear();
    this.destroyedSessions.clear();
    this.sessionListSeq = 0;
    this.lastAcceptedListSeq = 0;
    this.sessionDestroyedAt.clear();
    this.inflightViewSessions.clear();
    this.attachedSessions.clear();
    this.pendingProgramStatusSync.clear();
    this.syncedStatusBlocks.clear();
    this.activity.clearAll();
    this.subGens.clear();
    this.sessions = [];
    this.views.clear();
    this.activeSessionId = null;
    this.activeWindowId = null;
    this.focusedBlockId = null;
    this.transport.connect(targetId);
    this._renderChrome();
    this._renderStage();
  }

  _scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    if (!this.selectedTargetId || this.slotClosed) return;
    const delay = Math.min(15_000, 1000 * Math.pow(1.6, this.reconnectAttempt++));
    this.reconnectTimer = setTimeout(() => {
      if (!this.slotClosed && this.connState !== "connected" && this.selectedTargetId) {
        this.transport.connect(this.selectedTargetId);
      }
    }, delay);
  }

  _reconcileSessionMembership(rawList, reqSeq) {
    // Discard superseded out-of-order session.list responses (S4-R5-P1-02)!
    if (reqSeq < this.lastAcceptedListSeq) return null;
    this.lastAcceptedListSeq = reqSeq;

    const list = Array.isArray(rawList?.sessions) ? rawList.sessions : (Array.isArray(rawList) ? rawList : []);
    // Reject any session destroyed AFTER `reqSeq` started so delayed `session.list` replies never clear tombstones (R4-P1-03)!
    const filtered = list.filter((s) => {
      const id = getSessionId(s);
      if (!id) return false;
      const destroyedSeq = this.sessionDestroyedAt.get(id) || 0;
      return destroyedSeq <= reqSeq;
    });
    this.sessions = filtered;
    const validIds = new Set(filtered.map(getSessionId));
    // Invalidate & tombstone EVERY tracked session (cached views, epochs, AND all concurrent in-flight view RPCs) missing from `validIds`!
    const tracked = new Set([
      ...this.views.keys(),
      ...this.sessionRevisions.keys(),
      ...this.sessionEpochs.keys(),
      ...this.inflightViewSessions.keys(),
    ]);
    for (const k of tracked) {
      if (!validIds.has(k)) {
        this.sessionEpochs.set(k, (this.sessionEpochs.get(k) || 0) + 1);
        this.destroyedSessions.add(k);
        this.attachedSessions.delete(k);
        this.views.delete(k);
        this.sessionRevisions.delete(k);
      }
    }
    for (const id of validIds) {
      this.destroyedSessions.delete(id);
    }
    return validIds;
  }

  _markProgramStatusTouched(blockId, ids, { clearSubtree = false } = {}) {
    // Track live-touched IDs & cleared subtrees ONLY while a `program_status` sync RPC is pending for `blockId`
    // (bounded <= 64, membership-checked before overflow, S3-R7-P2-1 / S4-R8-P2-02 / S4-R8-P2-03).
    const track = this.pendingProgramStatusSync.get(blockId);
    if (!track || track.clearAll) return;
    const list = Array.isArray(ids) ? ids : [ids];
    if (!list.length) {
      track.clearAll = true;
      return;
    }
    for (const rawId of list) {
      const recId = String(rawId ?? "");
      if (clearSubtree) {
        if (!recId) {
          track.clearAll = true;
          return;
        }
        if (!track.clearPrefixes.has(recId)) {
          if (track.clearPrefixes.size < 64) track.clearPrefixes.add(recId);
          else track.overflow = true;
        }
      }
      if (track.ids.has(recId)) continue;
      if (track.ids.size < 64) {
        track.ids.add(recId);
      } else {
        track.overflow = true;
      }
    }
  }

  _ensureActiveSelection() {
    if (!this.activeSessionId || !this.sessions.some((s) => getSessionId(s) === this.activeSessionId)) {
      this.activeSessionId = getSessionId(this.sessions[0]) || null;
      if (this.activeSessionId) {
        const view = this.views.get(this.activeSessionId);
        this.activeWindowId = getWindowId(getActiveWindow(view)) || null;
        this._pushHistory(this.activeSessionId, this.activeWindowId);
      } else {
        this.activeWindowId = null;
        this.focusedBlockId = null;
      }
      return;
    }
    const view = this.views.get(this.activeSessionId);
    const wins = getSessionWindows(view);
    if (!wins.length) {
      this.activeWindowId = null;
      this.focusedBlockId = null;
      return;
    }
    if (!this.activeWindowId || !wins.some((w) => getWindowId(w) === this.activeWindowId)) {
      this.activeWindowId = getWindowId(getActiveWindow(view)) || null;
    }
  }

  async _syncBlockProgramStatus(sid, bid, gen, attempt = 0, { force = false } = {}) {
    // Coalesce concurrent/duplicate per-block startup syncs so overlapping RPCs cannot overwrite live tracking (S3-R8-P3-1 / S4-R8-P2-01)!
    if (!bid || this.pendingProgramStatusSync.has(bid)) return;
    if (!force && attempt === 0 && this.syncedStatusBlocks.has(bid)) return;
    const token = ++this._programStatusSyncToken;
    const track = { token, ids: new Set(), clearPrefixes: new Set(), clearAll: false, overflow: false };
    this.pendingProgramStatusSync.set(bid, track);
    let needResync = false;
    try {
      const res = await this._rpc(rexRpc.blockMethod(sid, bid, "program_status", {}));
      if (gen !== this.connGen || this.slotClosed || !this._isKnownBlock(bid)) return;
      if (this.pendingProgramStatusSync.get(bid)?.token !== token) return;
      if (!res || !Array.isArray(res.records)) return;
      if (track.overflow && !track.clearAll) {
        // Tracking capacity overflowed during this RPC: schedule at most ONE bounded retry (`attempt < 1`).
        // If the retry itself also overflows, discard the incomplete snapshot without overwriting live state or marking synced (S4-R9-P2-02)!
        if (attempt < 1) needResync = true;
      } else {
        const mapped = res.records.map((r) => ({
          id: String(r?.id ?? ""),
          state: normalizeActivityState(r?.state || r?.kind || "idle"),
          label: sanitizeDisplayText(r?.title || r?.label || r?.effective_app || r?.app || ""),
          detail: sanitizeDisplayText(r?.msg || r?.detail || r?.message || ""),
        }));
        this.activity.syncBlockRecords(bid, mapped, {
          preserveIds: track.ids,
          ignorePrefixes: track.clearPrefixes,
          ignoreAll: track.clearAll,
        });
        this.syncedStatusBlocks.add(bid);
      }
    } catch {
      // ignore unsupported/transient program_status errors
    } finally {
      if (this.pendingProgramStatusSync.get(bid)?.token === token) {
        this.pendingProgramStatusSync.delete(bid);
      }
    }
    if (needResync && gen === this.connGen && !this.slotClosed && this._isKnownBlock(bid)) {
      await this._syncBlockProgramStatus(sid, bid, gen, attempt + 1, { force: true });
    }
  }

  async _syncProgramStatusesForSessions(sessionIds, gen, { force = false } = {}) {
    const tasks = [];
    for (const sid of sessionIds) {
      const view = this.views.get(sid);
      if (!view) continue;
      for (const w of getSessionWindows(view)) {
        for (const blk of collectWindowBlocks(w)) {
          if (!blk?.block_id) continue;
          tasks.push(this._syncBlockProgramStatus(sid, blk.block_id, gen, 0, { force }));
        }
      }
    }
    if (tasks.length) {
      await Promise.all(tasks);
      if (gen === this.connGen && !this.slotClosed) {
        this._updatePaneHeaders();
        this._scheduleChromeRender();
      }
    }
  }

  async _syncInitialProgramStatuses(gen) {
    return this._syncProgramStatusesForSessions([...this.views.keys()], gen, { force: true });
  }

  /**
   * Shared membership reconciliation for EVERY `session.list` caller (bootstrap, session_destroyed,
   * session_created/updated/moved/labeled, and _moveSession) so missing views, active selection,
   * subscriptions, and initial `program_status` stay consistent under ANY RPC arrival order (S4-R8-P1-01)!
   */
  async _applyAcceptedSessionList(
    res,
    reqSeq,
    gen,
    { refreshSessionId = null, refreshAll = false, continueIfSuperseded = false } = {},
  ) {
    if (gen !== this.connGen || this.slotClosed) return false;
    const validIds = this._reconcileSessionMembership(res, reqSeq);
    if (validIds === null && !continueIfSuperseded) return false;

    const needView = new Set();
    for (const s of this.sessions) {
      const id = getSessionId(s);
      if (!id) continue;
      if (!this.views.has(id) || refreshAll || (refreshSessionId && id === refreshSessionId)) {
        needView.add(id);
      }
    }
    if (needView.size) {
      await Promise.all([...needView].map((id) => this._refreshSessionView(id, gen).catch(() => {})));
      if (gen !== this.connGen || this.slotClosed) return false;
    }

    this._ensureActiveSelection();
    this._pruneOrphanPanes();
    this._renderAll();
    this._syncSubscriptions();
    // Always reconcile unsynced blocks across all accepted views (deduped O(1) via syncedStatusBlocks & pendingProgramStatusSync, S4-R9-P2-01)!
    const statusSessions = [...this.views.keys()];
    if (statusSessions.length) {
      this._syncProgramStatusesForSessions(statusSessions, gen).catch(() => {});
    }
    return true;
  }

  async _bootstrapSessions(gen = this.connGen) {
    try {
      this._rpc(rexRpc.serverVersion()).then((v) => {
        if (gen !== this.connGen || !v || typeof v !== "object") return;
        this.serverInfo = {
          serverVersion: sanitizeDisplayText(v.rex_version || v.version, this.serverInfo.serverVersion),
          apiRevision: v.api_revision ?? this.serverInfo.apiRevision,
        };
      }).catch(() => {});

      await this._rpc(rexRpc.attachAll()).catch(() => {});
      const reqSeq = ++this.sessionListSeq;
      const listRes = await this._rpc(rexRpc.listSessions());
      if (gen !== this.connGen || this.slotClosed) return;

      // Apply listRes if fresh; if a newer event-triggered session.list already updated membership,
      // finish initializing views, selection, subscriptions, and statuses using `this.sessions` (S4-R6-P1-01 / S4-R8-P1-01)!
      await this._applyAcceptedSessionList(listRes, reqSeq, gen, {
        refreshAll: true,
        continueIfSuperseded: true,
      });
    } catch (err) {
      if (gen === this.connGen) {
        this._toast(`Failed to attach sessions: ${err.message}`, "crit");
      }
    }
  }

  async _refreshSessionView(sessionId, gen = this.connGen) {
    if (!sessionId || !this.transport || gen !== this.connGen || this.slotClosed) return null;
    if (this.destroyedSessions.has(sessionId)) return null;
    const reqEpoch = this.sessionEpochs.get(sessionId) || 0;
    this.inflightViewSessions.set(sessionId, (this.inflightViewSessions.get(sessionId) || 0) + 1);
    let raw;
    const needAttach = !this.attachedSessions.has(sessionId);
    try {
      if (needAttach) {
        // Real Rex 1.0.1 requires `session.attach` (not only `session.attach_all`) before `data.connect` / `own_block`,
        // and returns `{ client_id, view }` directly in one RPC. Fall back to `session.view` if a stub omits `.view`.
        raw = await this._rpc(rexRpc.attach(sessionId));
        if (gen === this.connGen && !this.slotClosed) {
          this.attachedSessions.add(sessionId);
          if (raw?.client_id && !this.myClientId) this.myClientId = raw.client_id;
        }
        if (!raw?.view && !Array.isArray(raw?.windows)) {
          raw = await this._rpc(rexRpc.viewSession(sessionId));
        }
      } else {
        raw = await this._rpc(rexRpc.viewSession(sessionId));
      }
    } finally {
      // Scope refcount decrement to its connection generation so a delayed prior-target reply cannot clobber current tracking (S4-R5-P1-03).
      if (gen === this.connGen) {
        const nextCount = (this.inflightViewSessions.get(sessionId) || 1) - 1;
        if (nextCount <= 0) this.inflightViewSessions.delete(sessionId);
        else this.inflightViewSessions.set(sessionId, nextCount);
      }
    }
    if (
      gen !== this.connGen ||
      this.slotClosed ||
      this.destroyedSessions.has(sessionId) ||
      (this.sessionEpochs.get(sessionId) || 0) !== reqEpoch
    ) {
      return null;
    }
    const view = raw?.view || raw?.session || raw;
    if (view && typeof view === "object") {
      const nextRev = Number(view.revision ?? 0);
      const prevRev = this.sessionRevisions.get(sessionId) ?? -1;
      if (nextRev === 0 || nextRev >= prevRev) {
        this.views.set(sessionId, view);
        if (nextRev > 0) this.sessionRevisions.set(sessionId, nextRev);
      }
    }
    return this.views.get(sessionId) || view;
  }

  _handleRexEvent(eventName, payload) {
    const gen = this.connGen;
    const eventSid = payload?.session_id || null;
    const sid = eventSid || this.activeSessionId;
    const name = String(eventName || "");

    // Ignore high-frequency per-keystroke/block events so they never trigger session.view RPC storms!
    if (name === "block_event" || name === "block.event" || name === "block_output" || name === "ports_changed") {
      return;
    }

    if (name === "title_changed" && payload?.block_id) {
      const pane = this.panes.get(payload.block_id);
      if (pane && typeof payload.title === "string") {
        const cleanTitle = sanitizeDisplayText(payload.title);
        if (cleanTitle !== pane.liveTitle) {
          pane.liveTitle = cleanTitle;
          this._updatePaneHeaders();
          this._scheduleChromeRender();
        }
      }
      return;
    }

    if (name === "bell" && payload?.block_id) {
      const loc = this._locateBlock(payload.block_id);
      this.activity.recordBell(payload.block_id, {
        isVisible: this._isBlockVisible(payload.block_id),
        windowId: loc?.windowId || null,
        settings: this.settings,
        tabName: loc?.tabName || "Terminal",
      });
      this._updatePaneHeaders();
      return;
    }

    if (name === "progress_report" && payload?.block_id) {
      // Real Rex 1.0.1 sends string states ("set", "indeterminate", "pause", "error", "remove") (S3-R5-P1-1)!
      const stateNum = normalizeProgressState(payload.state);
      const pct = Number(payload.progress ?? payload.percent ?? 0);
      this.activity.recordProgress(payload.block_id, stateNum, Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0);
      return;
    }

    if (name === "program_status_removed" && payload?.block_id) {
      // Real Rex 1.0.1 `program_status_removed` carries `{ ids: [...], reason }` (S3-R5-P2-1 / S4-R5-P2-05)!
      const ids = Array.isArray(payload.ids)
        ? payload.ids
        : (payload.id !== undefined ? [payload.id] : []);
      this._markProgramStatusTouched(payload.block_id, ids);
      this.activity.removeStatusRecords(payload.block_id, ids);
      this._updatePaneHeaders();
      return;
    }

    if ((name === "program_status_changed" || name === "program.status" || name === "program_status") && payload?.block_id) {
      // Real Rex 1.0.1 `program_status_changed` carries `{ id, record }` (fallback to `records[0]` / `status` / flat).
      const rec = (payload.record && typeof payload.record === "object")
        ? payload.record
        : (Array.isArray(payload.records) && payload.records.length
          ? payload.records[0]
          : ((payload.status && typeof payload.status === "object") ? payload.status : payload));
      const parsed = {
        id: String(payload.id ?? rec.id ?? ""),
        state: normalizeActivityState(rec.state || rec.kind || "idle"),
        label: sanitizeDisplayText(rec.title || rec.label || rec.effective_app || rec.app || payload.program || ""),
        detail: sanitizeDisplayText(rec.msg || rec.detail || rec.message || ""),
      };
      this._markProgramStatusTouched(payload.block_id, parsed.id);
      const loc = this._locateBlock(payload.block_id);
      this.activity.recordOsc7501(payload.block_id, parsed, {
        isVisible: this._isBlockVisible(payload.block_id),
        windowId: loc?.windowId || null,
        settings: this.settings,
        tabName: loc?.tabName || "Terminal",
      });
      this._updatePaneHeaders();
      return;
    }

    if (name === "session_destroyed" || name === "session.destroyed") {
      // NEVER guess activeSessionId when session_destroyed lacks session_id (prevents blanking wrong session!).
      if (eventSid) {
        const destroySeq = ++this.sessionListSeq;
        this.sessionDestroyedAt.set(eventSid, destroySeq);
        this.sessionEpochs.set(eventSid, (this.sessionEpochs.get(eventSid) || 0) + 1);
        this.destroyedSessions.add(eventSid);
        this.attachedSessions.delete(eventSid);
        this.views.delete(eventSid);
        this.sessionRevisions.delete(eventSid);
        this.sessions = this.sessions.filter((s) => getSessionId(s) !== eventSid);
        if (this.activeSessionId === eventSid) {
          this.activeSessionId = getSessionId(this.sessions[0]) || null;
          const nextView = this.activeSessionId ? this.views.get(this.activeSessionId) : null;
          this.activeWindowId = getWindowId(getActiveWindow(nextView)) || null;
        }
        this._pruneOrphanPanes();
        this._renderAll();
        this._syncSubscriptions();
      }
      const reqSeq = ++this.sessionListSeq;
      this._rpc(rexRpc.listSessions()).then((res) =>
        this._applyAcceptedSessionList(res, reqSeq, gen),
      ).catch(() => {});
      return;
    }

    if (
      name === "session.created" || name === "session_created" ||
      name === "session.updated" || name === "session_updated" ||
      name === "session_moved" || name === "session_label_changed" ||
      name === "session_labeled" || name === "session_renamed"
    ) {
      const isCreate = name === "session.created" || name === "session_created";
      if (eventSid && isCreate) {
        this.sessionDestroyedAt.delete(eventSid);
        this.destroyedSessions.delete(eventSid);
      }
      const reqSeq = ++this.sessionListSeq;
      this._rpc(rexRpc.listSessions()).then((res) =>
        this._applyAcceptedSessionList(res, reqSeq, gen, { refreshSessionId: sid }),
      ).catch(() => {});
      return;
    }

    if (sid) {
      this._refreshSessionView(sid, gen).then(() => {
        if (gen !== this.connGen) return;
        this._ensureActiveSelection();
        this._pruneOrphanPanes();
        this._renderAll();
        this._syncSubscriptions();
      }).catch(() => {});
    }
  }

  _isKnownBlock(blockId) {
    if (!blockId) return false;
    for (const view of this.views.values()) {
      for (const w of getSessionWindows(view)) {
        if (collectWindowBlocks(w).some((b) => b.block_id === blockId)) return true;
      }
    }
    return false;
  }

  _handlePtyOutput(blockId, bytes) {
    if (!this.wasm || !bytes?.byteLength) return;
    let pane = this.panes.get(blockId);
    if (!pane) {
      // Never recreate a WASM terminal handle from stale output after a block/session was destroyed!
      if (!this._isKnownBlock(blockId)) return;
      pane = this._createPaneRecord(blockId);
    }
    this.failedBlocks.delete(blockId);
    const wasSync = pane.syncOutput;
    const evMask = this.wasm.feed(pane.handle, bytes);
    const isSync = (evMask & EV_SYNC_ACTIVE) !== 0;
    pane.syncOutput = isSync;
    if (isSync && !wasSync) {
      // Latch timeout on 0 -> 1 entry into DEC ?2026h: once expired, rendering stays unblocked
      // until DEC ?2026l actually exits synchronized output (continuous traffic cannot starve rAF!).
      pane.syncLatched = false;
      clearTimeout(pane.syncTimer);
      pane.syncTimer = setTimeout(() => {
        pane.syncTimer = 0;
        if (pane.syncOutput) {
          pane.syncLatched = true;
          pane.dirty = true;
        }
      }, SYNC_OUTPUT_SAFETY_MS);
    } else if (!isSync) {
      if (pane.syncTimer) {
        clearTimeout(pane.syncTimer);
        pane.syncTimer = 0;
      }
      pane.syncLatched = false;
    }
    pane.dirty = true;
    if (pane.mounted && (pane.panOverflowY || pane.panOverflowX) && pane.panFollowBottom) {
      this._followForeignPaneCursor(pane);
    }

    if (evMask & (EV_TITLE | EV_BELL | EV_OSC_7501 | EV_OSC_9_4 | EV_CWD | EV_OSC_133 | EV_OSC_7577)) {
      const events = this.wasm.drainEvents(pane.handle);
      const isVisible = this._isBlockVisible(blockId);
      const loc = this._locateBlock(blockId);
      const windowId = loc?.windowId || null;
      const tabName = loc?.tabName || "Terminal";
      for (const ev of events) {
        if (ev.t === "title") {
          const cleanTitle = sanitizeDisplayText(ev.v);
          if (cleanTitle !== pane.liveTitle) {
            pane.liveTitle = cleanTitle;
            this._updatePaneHeaders();
            this._scheduleChromeRender();
          }
        } else if (ev.t === "bell") {
          this.activity.recordBell(blockId, { isVisible, windowId, settings: this.settings, tabName });
        } else if (ev.t === "osc7501") {
          const parsed = parseOsc7501(ev.v);
          if (parsed) {
            this._markProgramStatusTouched(blockId, parsed.id, { clearSubtree: Boolean(parsed.clear) });
            this.activity.recordOsc7501(blockId, parsed, { isVisible, windowId, settings: this.settings, tabName });
            this._updatePaneHeaders();
          }
        } else if (ev.t === "progress") {
          this.activity.recordProgress(blockId, ev.s, ev.p);
        }
      }
    }
  }

  _startRenderLoop() {
    const tick = () => {
      if (this.slotClosed) return;
      if (this.active && this.wasm) {
        for (const pane of this.panes.values()) {
          if (pane.mounted && pane.renderer && pane.dirty && (!pane.syncOutput || pane.syncLatched)) {
            try {
              pane.renderer.render(this.wasm, pane.handle, {
                focused: this.windowFocused && this.slots.selected === this && pane.blockId === this.focusedBlockId,
              });
              pane.dirty = false;
            } catch {
              // Isolate renderer exception and keep dirty=true so replacement Canvas2D paints on next frame!
              this._fallbackPaneToCanvas2D(pane);
            }
          }
        }
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  _currentTheme() {
    const all = [...REX_THEMES, ...(this.settings.customThemes || [])];
    return all.find((t) => t.id === this.settings.themeId) || getThemeById("midnight");
  }

  _applySettingsToDom() {
    const theme = this._currentTheme();
    applyThemeCssVars(this.rootEl, theme);
    this.rootEl.classList.toggle("no-outline", this.settings.activePaneOutline === false);
    this.rootEl.dataset.density = this.settings.density || "comfortable";
    this.rootEl.dataset.paneHeaders = this.settings.paneHeaders || "density";
    this.rootEl.style.setProperty("--rr-scale", String(this.settings.uiScale || 1));

    const ac = this.settings.autocorrect ? "on" : "off";
    this.imeEl.setAttribute("autocorrect", ac);
    this.imeEl.setAttribute("autocomplete", "off");
    this.imeEl.setAttribute("autocapitalize", "off");
    this.imeEl.setAttribute("spellcheck", String(Boolean(this.settings.autocorrect)));
    this.keyBar.configure();
    this._scheduleVisualViewportSync();

    for (const pane of this.panes.values()) {
      if (pane.renderer) {
        try {
          pane.renderer.setTheme(theme);
          pane.renderer.setFont({
            fontFamily: this.settings.fontFamily,
            fontSize: this.settings.fontSize,
            lineHeight: this.settings.lineHeight,
            padding: this.settings.padding,
          });
          pane.dirty = true;
        } catch {
          // If new font size exceeds WebGL2 MAX_TEXTURE_SIZE, deliberately activate Canvas2D fallback (R4-P1-04)!
          this._fallbackPaneToCanvas2D(pane);
        }
      }
    }
    this.fitAllVisiblePanes();
  }

  _updateSettings(patch, options) {
    if (this.slotClosed) return;
    Object.assign(this.slots.settings, patch);
    saveStoredSettings(this.slots.settings);
    // The sidebar is local navigation. Appearance and input preferences apply to all slots.
    const shared = { ...patch };
    delete shared.sidebarOpen;
    delete shared.sidebarTab;
    for (const slot of this.slots.items) {
      if (slot === this) slot._applySettingsPatch(patch, options);
      else if (Object.keys(shared).length) slot._applySettingsPatch(shared, options);
    }
  }

  _applySettingsPatch(patch, { preserveToolbarFocus = true } = {}) {
    const rendererChanged = Boolean(patch.renderer && patch.renderer !== this.settings.renderer);
    this.settings = { ...this.settings, ...patch };
    if ("autocorrect" in patch) this.input.clearWord();
    if (patch.openKeyboardManually) {
      this._keyboardWanted = false;
      if (document.activeElement === this.imeEl) this.rootEl.focus({ preventScroll: true });
    }
    if (rendererChanged) {
      for (const pane of this.panes.values()) {
        if (pane.mounted) {
          this._attachRenderer(pane);
        } else if (pane.renderer) {
          pane.renderer.dispose();
          pane.renderer = null;
        }
      }
    }
    this._applySettingsToDom();
    this._updatePaneHeaders();
    this._renderChrome({ preserveToolbarFocus });
    this._scheduleFit();
  }

  _activeView() {
    return this.activeSessionId ? this.views.get(this.activeSessionId) : null;
  }

  _activeWindow() {
    const view = this._activeView();
    const wins = getSessionWindows(view);
    if (!wins.length) return null;
    return wins.find((w) => getWindowId(w) === this.activeWindowId) || getActiveWindow(view);
  }

  _isFloatingMinimized(blockId, serverState = "normal") {
    const geom = this.localFloating.get(blockId);
    if (geom && geom.minimizedOverride !== undefined) return Boolean(geom.minimizedOverride);
    return serverState === "minimized" || Boolean(geom?.minimized);
  }

  _isBlockVisible(blockId) {
    const win = this._activeWindow();
    if (!win) return false;
    const blk = collectWindowBlocks(win).find((b) => b.block_id === blockId);
    if (!blk) return false;
    if (blk.layerKind === "floating" || this.localFloating.has(blockId)) {
      return !this._isFloatingMinimized(blockId, blk.layerState);
    }
    return true;
  }

  _locateBlock(blockId) {
    for (const view of this.views.values()) {
      const wins = getSessionWindows(view);
      for (let i = 0; i < wins.length; i++) {
        if (collectWindowBlocks(wins[i]).some((b) => b.block_id === blockId)) {
          return { windowId: getWindowId(wins[i]), tabName: this._tabLabel(wins[i], i) };
        }
      }
    }
    return null;
  }

  _pruneOrphanPanes() {
    const valid = new Set();
    for (const view of this.views.values()) {
      for (const w of getSessionWindows(view)) {
        for (const b of collectWindowBlocks(w)) {
          if (b.block_id) valid.add(b.block_id);
        }
      }
    }
    for (const bid of [...this.panes.keys()]) {
      if (!valid.has(bid)) {
        this._disposePane(bid);
        this.localFloating.delete(bid);
        this.failedBlocks.delete(bid);
        this.subGens.delete(bid);
      }
    }
    for (const bid of [...this.pendingProgramStatusSync.keys()]) {
      if (!valid.has(bid)) this.pendingProgramStatusSync.delete(bid);
    }
    for (const bid of [...this.syncedStatusBlocks]) {
      if (!valid.has(bid)) this.syncedStatusBlocks.delete(bid);
    }
    for (const [wid, sid] of this.pinned) {
      if (!getSessionWindows(this.views.get(sid)).some(win => getWindowId(win) === wid)) this.pinned.delete(wid);
    }
    this.activity.pruneBlocks(valid);
  }

  _releaseHiddenRenderers() {
    // Free GPU/WebGL2 contexts for off-screen tabs while retaining WASM terminal ring buffers!
    for (const pane of this.panes.values()) {
      if (!pane.mounted && pane.renderer) {
        pane.renderer.dispose();
        pane.renderer = null;
      }
    }
  }

  _syncSubscriptions() {
    if (!this.transport || this.connState !== "connected") return;
    const ids = new Set();
    if (this.activeSessionId) {
      const win = this._activeWindow();
      if (win) {
        for (const b of collectWindowBlocks(win)) {
          if (!b.block_id) continue;
          // Subscribe tiled blocks and ALL visible floating blocks (including restored server-minimized ones!).
          if ((b.layerKind === "floating" || this.localFloating.has(b.block_id)) && this._isFloatingMinimized(b.block_id, b.layerState)) {
            continue;
          }
          ids.add(b.block_id);
        }
      }
    }
    const subSig = this.activeSessionId && ids.size ? `${this.activeSessionId}|${[...ids].sort().join(",")}` : "";
    if (!subSig) {
      for (const oldId of this.subscribedBlockIds) {
        const oldPane = this.panes.get(oldId);
        if (oldPane) {
          oldPane.hydrated = false;
          oldPane.hydrating = false;
        }
        this._expirePasteModal(oldId);
      }
      this.subscribedBlockIds.clear();
      if (this._lastSubSig !== "") {
        const prevSid = this.activeSessionId || this._lastSubSessionId || "";
        this._lastSubSig = "";
        this._lastSubSessionId = null;
        this.transport.subscribe(prevSid, [], {});
      }
      return;
    }
    if (subSig === this._lastSubSig) return;

    // Invalidate readiness for blocks leaving the subscription set and require fresh hydration
    // for blocks newly entering/re-entering under gateway-managed hydration!
    for (const oldId of this.subscribedBlockIds) {
      if (!ids.has(oldId)) {
        const oldPane = this.panes.get(oldId);
        if (oldPane) {
          oldPane.hydrated = false;
          oldPane.hydrating = false;
        }
        this._expirePasteModal(oldId);
        this.reauthBufferable.delete(oldId);
        this.reauthPoisoned.delete(oldId);
        this.reauthInputQueue.delete(oldId);
      }
    }
    if (this.gatewayManagedHydration) {
      for (const newId of ids) {
        if (!this.subscribedBlockIds.has(newId)) {
          const newPane = this.panes.get(newId);
          if (newPane) {
            newPane.hydrated = false;
            newPane.hydrating = true;
          }
        }
      }
    }
    const subGens = {};
    for (const bid of ids) {
      // Increment generation on EVERY subscription entry/re-entry so delayed lifecycle completions
      // from an earlier subscription can NEVER prematurely reopen input on a re-entered tab!
      const g = !this.subscribedBlockIds.has(bid)
        ? (this.subGens.get(bid) || 0) + 1
        : (this.subGens.get(bid) || 1);
      this.subGens.set(bid, g);
      subGens[bid] = g;
    }
    this._lastSubSig = subSig;
    this._lastSubSessionId = this.activeSessionId;
    this.subscribedBlockIds = new Set(ids);
    this.transport.subscribe(this.activeSessionId, [...ids], subGens);

    if (!this.gatewayManagedHydration) {
      for (const bid of ids) {
        const pane = this.panes.get(bid);
        if (pane && !pane.hydrated) {
          pane.hydrated = true;
          this._hydratePaneViaFormat(this.activeSessionId, bid, pane);
        }
      }
    }
  }

  async _hydratePaneViaFormat(sessionId, blockId, pane) {
    let fedBytes = 0;
    let truncated = false;
    try {
      const res = await this._rpc(rexRpc.blockFormat(sessionId, blockId, MAX_HYDRATE_BYTES));
      if (!res || this.slotClosed || this.panes.get(blockId) !== pane) return;
      const initial = typeof res.content === "string"
        ? res.content
        : (typeof res.data === "string" ? res.data : (typeof res.text === "string" ? res.text : ""));
      const te = new TextEncoder();
      const initialBytes = te.encode(initial);
      truncated = Boolean(res.truncated);
      if (initialBytes.byteLength && this.wasm) {
        if (initialBytes.byteLength > MAX_HYDRATE_TOTAL_BYTES) truncated = true;
        const clampedInit = initialBytes.byteLength > MAX_HYDRATE_TOTAL_BYTES
          ? initialBytes.subarray(0, MAX_HYDRATE_TOTAL_BYTES)
          : initialBytes;
        this.wasm.feed(pane.handle, clampedInit);
        pane.dirty = true;
        fedBytes = clampedInit.byteLength;
      }
      // Paginate blob_read strictly within MAX_HYDRATE_TOTAL_BYTES (8 MiB) until EOF (S4-R5-P2-06)!
      if (res.id && fedBytes < MAX_HYDRATE_TOTAL_BYTES) {
        let offset = initialBytes.byteLength;
        let sawEof = false;
        for (let i = 0; i < MAX_HYDRATE_CHUNKS && fedBytes < MAX_HYDRATE_TOTAL_BYTES; i++) {
          const remaining = MAX_HYDRATE_TOTAL_BYTES - fedBytes;
          const reqBytes = Math.min(MAX_HYDRATE_BYTES, remaining);
          const chunk = await this._rpc(rexRpc.blockBlobRead(sessionId, blockId, res.id, offset, reqBytes));
          const text = typeof chunk?.content === "string" ? chunk.content : (typeof chunk?.data === "string" ? chunk.data : "");
          if (!text || this.slotClosed || this.panes.get(blockId) !== pane) {
            if (!text) sawEof = true;
            break;
          }
          const rawBytes = te.encode(text);
          if (rawBytes.byteLength > remaining) truncated = true;
          const toFeed = rawBytes.byteLength > remaining ? rawBytes.subarray(0, remaining) : rawBytes;
          if (toFeed.byteLength) {
            this.wasm.feed(pane.handle, toFeed);
            pane.dirty = true;
            fedBytes += toFeed.byteLength;
          }
          offset += rawBytes.byteLength;
          // Rex 1.0.1 `blob_read` may return chunks shorter than `max_bytes` before EOF; stop ONLY on `eof`, empty read, or cap!
          if (chunk?.eof === true || chunk?.done === true || rawBytes.byteLength === 0) {
            sawEof = true;
            break;
          }
          if (fedBytes >= MAX_HYDRATE_TOTAL_BYTES) {
            truncated = true;
            break;
          }
        }
        if (!sawEof) truncated = true;
      }
    } catch {
      // If pagination throws/rejects mid-stream after partial output, ensure CAN still restores parser to Ground (S4-R7-P2-01)!
      if (fedBytes > 0) truncated = true;
    } finally {
      // If hydration was cut off or interrupted mid-stream, emit CAN (0x18) so any incomplete OSC/CSI/DCS/UTF-8 sequence
      // is cleanly aborted back to Ground and cannot swallow subsequent live output (S4-R6-P2-01 / S4-R7-P2-01)!
      if (truncated && this.wasm && !this.slotClosed && this.panes.get(blockId) === pane) {
        this.wasm.feed(pane.handle, new Uint8Array([0x18]));
        pane.dirty = true;
      }
    }
  }

  _scheduleChromeRender() {
    if (this._chromeRaf || this.slotClosed) return;
    this._chromeRaf = requestAnimationFrame(() => {
      this._chromeRaf = 0;
      if (!this.slotClosed) this._renderChrome({ preserveToolbarFocus: true });
    });
  }

  _renderAll({ focusTerminal = false } = {}) {
    this._renderChrome({ preserveToolbarFocus: false });
    this._renderStage();
    this._updateDocumentTitle();
    this._emitAttentionSummary();
    if (
      focusTerminal &&
      this.focusedBlockId &&
      !this.modals.isOpen() && !this.palette.isOpen() && !this.ctxMenu.isOpen() && !this.inlineRenameWindowId
    ) {
      this._restoreTerminalFocus();
    }
  }

  _updateDocumentTitle() {
    const sess = this.sessions.find((s) => getSessionId(s) === this.activeSessionId);
    const view = this._activeView();
    const wins = getSessionWindows(view);
    const winIdx = wins.findIndex((w) => getWindowId(w) === this.activeWindowId);
    const win = wins[winIdx] || wins[0];
    const target = this.targets.find((t) => t.id === this.selectedTargetId);
    const parts = [];
    if (win) parts.push(this._tabLabel(win, Math.max(0, winIdx)));
    if (sess) parts.push(resolveSessionLabel(sess));
    const title = parts.length
      ? `${parts.join(" - ")}${target ? ` · ${target.label}` : ""}`
      : (target ? target.label : "Rex Rune Web");
    if (this.slots.selected === this) this.onTitleChange?.(title);
  }

  _allWindowSummaries() {
    const entries = [];
    for (let si = 0; si < this.sessions.length; si++) {
      const s = this.sessions[si];
      const sid = getSessionId(s);
      const view = this.views.get(sid);
      const wins = getSessionWindows(view);
      for (let wi = 0; wi < wins.length; wi++) {
        const w = wins[wi];
        const wid = getWindowId(w);
        const blocks = collectWindowBlocks(w);
        const bids = blocks.map((b) => b.block_id).filter(Boolean);
        entries.push({
          sessionId: sid,
          sessionLabel: resolveSessionLabel(s, si),
          windowId: wid,
          windowLabel: this._tabLabel(w, wi),
          blockIds: bids,
          summary: this.activity.summarizeWindow(wid, bids),
        });
      }
    }
    return entries;
  }

  _emitAttentionSummary() {
    this.onAttentionChange?.(this.getAttentionSummary());
  }

  _renderChrome({ preserveToolbarFocus = false } = {}) {
    if (!this.inlineRenameWindowId) {
      this._renderToolbar({ preserveFocus: preserveToolbarFocus });
    }
    this._renderSidebar();
  }

  _tabLabel(win, index) {
    if (!sanitizeDisplayText(win?.label)) {
      const first = collectWindowBlocks(win)[0];
      const live = this.panes.get(first?.block_id)?.liveTitle;
      if (live && !sanitizeDisplayText(first?.label)) return live;
    }
    return resolveTabLabel(win, index);
  }

  hostLabel() {
    const target = this.targets.find(t => t.id === this.selectedTargetId);
    return sanitizeDisplayText(target?.label, target?.id || "Rex");
  }

  _revealTab() {
    const strip = this.toolbarEl.querySelector(".rr-tabs");
    const active = strip?.querySelector(".rr-tab.editing") || strip?.querySelector(".rr-tab.active");
    if (!active) return;
    const rail = strip.getBoundingClientRect(), tab = active.getBoundingClientRect();
    if (tab.left < rail.left || tab.width > rail.width) strip.scrollLeft += tab.left - rail.left;
    else if (tab.right > rail.right) strip.scrollLeft += tab.right - rail.right;
  }

  pinButtons() {
    const buttons = [];
    for (const [wid, sid] of this.pinned) {
      const windows = getSessionWindows(this.views.get(sid));
      const index = windows.findIndex(win => getWindowId(win) === wid);
      if (index === -1) continue;
      const label = this.hostLabel() + " · " + this._tabLabel(windows[index], index);
      buttons.push(el("button", {
        type: "button", class: "rr-pin", text: label, title: label,
        "data-pin": this.slotId + "/" + wid,
        "data-rr-ctl": "pin-" + wid,
        "aria-current": String(this.slots.selected === this && this.activeWindowId === wid),
        onClick: () => {
          this.slots.select(this);
          this._focusWindow(sid, wid);
        },
        onContextmenu: ev => {
          ev.preventDefault();
          this.slots.select(this);
          this._openTabContextMenu(ev.clientX, ev.clientY, sid, windows[index], index, windows);
        },
      }));
    }
    return buttons;
  }

  _renderToolbar({ preserveFocus = false } = {}) {
    const prevFocus = preserveFocus && document.activeElement instanceof HTMLElement && this.toolbarEl.contains(document.activeElement)
      ? {
          ctl: document.activeElement.getAttribute("data-rr-ctl"),
          winId: document.activeElement.closest("[data-window-id]")?.getAttribute("data-window-id") || null,
          isClose: document.activeElement.classList.contains("rr-tab-close"),
        }
      : null;

    const view = this._activeView();
    const wins = getSessionWindows(view);
    const allEntries = this._allWindowSummaries();
    const globalAct = this.activity.globalSummary(allEntries, this.activeWindowId);

    const session = this.sessions.find(s => getSessionId(s) === this.activeSessionId);
    const targetSelect = el("select", {
      class: "rr-host-select",
      "data-rr-ctl": "target-select",
      "aria-label": "Rex host",
      disabled: !this.targets.length,
      onChange: (ev) => this.connectTarget(ev.target.value),
    }, ...(this.targets.length
      ? this.targets.map((t) => el("option", {
          value: t.id,
          selected: t.id === this.selectedTargetId,
          text: `${sanitizeDisplayText(t.label, t.id)}${t.available ? "" : " (offline)"}`,
        }))
      : [el("option", { value: "", text: "No hosts configured" })]));

    const troubleMap = {
      connecting: ["info", "Connecting…"],
      reconnecting: ["warn", this.connDetail || "Reconnecting…"],
      idle_disconnected: ["warn", "Paused (inactivity)"],
      disconnected: ["warn", "Disconnected"],
      auth_expired: ["crit", "Sign in required"],
      error: ["crit", "Offline"],
    };
    const trouble = troubleMap[this.connState] || null;
    const showReconnect = (
      this.connState === "reconnecting" ||
      this.connState === "idle_disconnected" ||
      this.connState === "disconnected" ||
      this.connState === "error" ||
      this.connState === "idle"
    ) && Boolean(this.selectedTargetId);

    const tabNodes = wins.map((w, idx) => {
      const wid = getWindowId(w);
      const isAct = wid === this.activeWindowId;
      const tabName = this._tabLabel(w, idx);
      const blocks = collectWindowBlocks(w);
      const bids = blocks.map((b) => b.block_id).filter(Boolean);
      const act = this.activity.summarizeWindow(wid, bids);

      if (this.inlineRenameWindowId === wid) {
        const inp = el("input", {
          type: "text",
          class: "rr-tab-rename-input",
          value: tabName,
          "aria-label": "Rename tab",
          onClick: (ev) => ev.stopPropagation(),
        });
        let done = false;
        const finish = (commit) => {
          if (done) return;
          done = true;
          const next = inp.value.trim();
          this.inlineRenameWindowId = null;
          if (commit && next && next !== tabName) {
            this._renameWindow(this.activeSessionId, wid, next);
          } else {
            this._renderToolbar();
            this._renderSidebar();
          }
        };
        inp.addEventListener("keydown", (ev) => {
          ev.stopPropagation();
          if (ev.key === "Enter") { ev.preventDefault(); finish(true); }
          else if (ev.key === "Escape") { ev.preventDefault(); finish(false); }
        });
        // Defer blur commit by one macrotask so clicking toolbar controls during inline rename completes cleanly!
        inp.addEventListener("blur", () => setTimeout(() => {
          if (document.hasFocus() && !document.hidden && document.activeElement !== inp) finish(true);
        }, 0));
        queueMicrotask(() => { inp.focus(); inp.select(); });
        return el("div", { class: "rr-tab active editing", "data-window-id": wid }, inp);
      }

      let wordChip = null;
      if (act.state === "waiting") wordChip = el("span", { class: "rr-tab-word warn", text: "Needs you" });
      else if (act.state === "error") wordChip = el("span", { class: "rr-tab-word danger", text: "Error" });
      else if (act.state === "paused") wordChip = el("span", { class: "rr-tab-word warn", text: act.progressPct ? `Paused ${act.progressPct}%` : "Paused" });
      else if (!isAct && act.state === "done") wordChip = el("span", { class: "rr-tab-word accent", text: "Done" });
      else if (!isAct && act.bell) wordChip = el("span", { class: "rr-tab-word warn", text: "Bell" });
      else if (this.settings.showWorkingWord && act.state === "working" && !act.progressState) {
        wordChip = el("span", { class: "rr-tab-word muted", text: "Working" });
      }

      const progressBar = act.progressState
        ? el("span", {
            class: `rr-tab-progress state-${act.progressState}`,
            style: { width: `${Math.max(8, act.progressPct || 100)}%` },
          })
        : null;

      return el("div", {
        class: `rr-tab${isAct ? " active" : ""}`,
        "data-window-id": wid,
        draggable: "true",
        onDragstart: ev => {
          this.draggedTab = { sid: this.activeSessionId, wid };
          ev.dataTransfer.effectAllowed = "move";
          ev.dataTransfer.setData("application/x-rex-tab", wid);
        },
        onDragend: () => { this.draggedTab = null; },
        onDragover: ev => { if (this.draggedTab) ev.preventDefault(); },
        onDrop: ev => {
          ev.preventDefault();
          const tab = this.draggedTab;
          this.draggedTab = null;
          if (tab && tab.wid !== wid && tab.sid === this.activeSessionId) this._moveWindow(tab.sid, tab.wid, idx);
        },
        title: `${tabName} — Right-click for menu, double-click to rename`,
        onAuxclick: (ev) => {
          if (ev.button === 1) {
            ev.preventDefault();
            this._requestCloseWindow(this.activeSessionId, wid, tabName);
          }
        },
        onContextmenu: (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this._openTabContextMenu(ev.clientX, ev.clientY, this.activeSessionId, w, idx, wins);
        },
      },
        el("button", {
          type: "button",
          class: "rr-tab-main",
          "aria-current": isAct ? "page" : "false",
          onClick: () => this._focusWindow(this.activeSessionId, wid),
          onDblclick: (ev) => {
            ev.stopPropagation();
            this._startInlineTabRename(wid);
          },
        },
          this.settings.showTabNumbers && idx < 9 ? el("span", { class: "rr-tab-num", text: String(idx + 1) }) : null,
          el("span", { class: "rr-tab-title", text: tabName }),
          wordChip,
          act.muted ? icon("bellOff", 11) : null,
        ),
        el("button", {
          type: "button",
          class: "rr-tab-close",
          "aria-label": `Close tab ${tabName}`,
          title: "Close tab",
          onClick: (ev) => {
            ev.stopPropagation();
            this._requestCloseWindow(this.activeSessionId, wid, tabName);
          },
        }, icon("close", 11)),
        progressBar,
      );
    });

    const tabStrip = el("nav", { class: "rr-tabs", "aria-label": "Session tabs" },
      ...tabNodes,
      el("button", {
        type: "button",
        class: "rr-icon-btn sm",
        "data-rr-ctl": "new-tab",
        disabled: this.connState !== "connected" || !this.activeSessionId,
        "aria-label": "New tab",
        title: "New tab (Ctrl+Alt+T)",
        onClick: () => this._newWindow(this.activeSessionId),
      }, icon("plus", 14)),
    );

    let activityChip = null;
    if (globalAct.totalAttention > 0) {
      const parts = [];
      if (globalAct.waiting > 0) parts.push(`${globalAct.waiting} ${globalAct.waiting === 1 ? "needs" : "need"} you`);
      if (globalAct.errors > 0) parts.push(`${globalAct.errors} ${globalAct.errors === 1 ? "error" : "errors"}`);
      activityChip = el("button", {
        type: "button",
        class: `rr-activity-chip ${globalAct.severity}`,
        "data-rr-ctl": "activity-chip",
        text: parts.join(" · "),
        onClick: () => this._groupActivity("state"),
      });
    }

    const hasPane = Boolean(this.focusedBlockId && this.connState === "connected");

    setChildren(
      this.toolbarEl,
      el("button", {
        type: "button",
        class: `rr-icon-btn${this.settings.sidebarOpen ? " active" : ""}`,
        "data-rr-ctl": "sidebar-toggle",
        "aria-label": "Toggle sidebar",
        "aria-expanded": String(this.settings.sidebarOpen),
        title: "Toggle sidebar (Ctrl+Shift+B)",
        onClick: () => this._updateSettings({ sidebarOpen: !this.settings.sidebarOpen }),
      }, icon("sidebar", 15)),
      this.settings.openKeyboardManually && this.settings.keyBarMode === "never" ? el("button", {
        type: "button", class: "rr-icon-btn", "aria-label": "Toggle keyboard", text: "⌨",
        onMousedown: ev => ev.preventDefault(), onClick: () => this._toggleKeyboard(),
      }) : null,
      session ? el("button", {
        type: "button", class: "rr-identity", text: resolveSessionLabel(session),
        "data-rr-ctl": "session-switch", title: "Switch session (Ctrl+K)",
        onClick: () => this._openSessionSwitcher(),
      }) : null,
      targetSelect,
      trouble ? el("span", { class: `rr-conn-pill ${trouble[0]}`, role: "status", title: this.connDetail, text: trouble[1] }) : null,
      showReconnect ? el("button", {
        type: "button",
        class: "rr-btn sm",
        "data-rr-ctl": "reconnect-btn",
        text: "Reconnect",
        onClick: () => {
          this.reconnectAttempt = 0;
          this.connectTarget(this.selectedTargetId);
        },
      }) : null,
      this.slots.items.length === 1 && this.pinned.size
        ? el("nav", { class: "rr-pins", "aria-label": "Pinned tabs" }, ...this.pinButtons()) : null,
      tabStrip,
      el("span", { class: "rr-copy-status", hidden: true }),
      el("div", { class: "rr-shared-controls" },
        el("button", {
          type: "button", class: "rr-icon-btn sm", "aria-label": "Pane actions", title: "Pane actions",
          onClick: ev => {
            const box = ev.currentTarget.getBoundingClientRect();
            this._openPaneContextMenu(box.left, box.bottom, this.focusedBlockId);
          },
        }, icon("terminal", 14)),
        el("button", {
          type: "button", class: "rr-icon-btn sm", "aria-label": "Close pane", title: "Close pane",
          onClick: () => this._requestCloseBlock(this.focusedBlockId, this._tabLabel(this._activeWindow())),
        }, icon("close", 12)),
      ),
      activityChip,
      this.undoAvailable ? el("button", {
        type: "button",
        class: "rr-icon-btn",
        "data-rr-ctl": "undo-close",
        "aria-label": "Undo close",
        title: "Undo close (Ctrl+Shift+U)",
        onClick: () => this._undoClose(),
      }, icon("undo", 14)) : null,
      el("button", {
        type: "button",
        class: "rr-icon-btn rr-hide-xs",
        "data-rr-ctl": "split-right",
        disabled: !hasPane,
        "aria-label": "Split pane right",
        title: "Split right (Ctrl+Shift+D)",
        onClick: () => this._splitPane("right"),
      }, icon("splitH", 14)),
      el("button", {
        type: "button",
        class: "rr-icon-btn rr-hide-xs",
        "data-rr-ctl": "split-down",
        disabled: !hasPane,
        "aria-label": "Split pane down",
        title: "Split down (Ctrl+Alt+D)",
        onClick: () => this._splitPane("down"),
      }, icon("splitV", 14)),
      el("button", {
        type: "button",
        class: "rr-icon-btn rr-hide-xs",
        "data-rr-ctl": "find-btn",
        disabled: !hasPane,
        "aria-label": "Find in scrollback",
        title: "Find in scrollback (Ctrl+Shift+F)",
        onClick: () => this._openFindBar(),
      }, icon("search", 14)),
      el("button", {
        type: "button",
        class: "rr-icon-btn",
        "data-rr-ctl": "palette-btn",
        "aria-label": "Command palette",
        title: "Command Palette (Ctrl+Shift+P)",
        onClick: () => this._openCommandPalette(),
      }, icon("command", 14)),
      el("button", {
        type: "button",
        class: "rr-icon-btn",
        "data-rr-ctl": "settings-btn",
        "aria-label": "Settings",
        title: "Settings (Ctrl+,)",
        onClick: () => this._openSettings(),
      }, icon("settings", 14)),
      el("button", {
        type: "button", class: "rr-icon-btn", "data-rr-ctl": "slot-menu",
        "aria-label": "Workspace actions", title: "Workspace actions",
        onClick: ev => this.slots.openMenu(this, ev.currentTarget),
      }, icon("dots", 15)),
    );
    this.slots.renderPins();
    this._updateCopyChip(this.panes.get(this.focusedBlockId));
    this._revealTab();

    if (prevFocus && !this.inlineRenameWindowId) {
      let restore = null;
      if (prevFocus.ctl) {
        restore = this.toolbarEl.querySelector(`[data-rr-ctl="${CSS.escape(prevFocus.ctl)}"]`);
      } else if (prevFocus.winId) {
        const cls = prevFocus.isClose ? ".rr-tab-close" : ".rr-tab-main";
        restore = this.toolbarEl.querySelector(`[data-window-id="${CSS.escape(prevFocus.winId)}"] ${cls}`);
      }
      if (restore && !restore.disabled) restore.focus({ preventScroll: true });
    }
  }

  _startInlineTabRename(windowId) {
    this.inlineRenameWindowId = windowId;
    this._renderToolbar();
  }

  _groupActivity(sidebarTab) {
    this._updateSettings({ sidebarOpen: true, sidebarTab });
    this._restoreActivityRow();
  }

  _restoreActivityRow() {
    const rows = [...this.sidebarBodyEl.querySelectorAll("button[data-window-id]")];
    const selected = rows.find(row => row.dataset.windowId === this.sidebarSelection) ||
      rows.find(row => row.classList.contains("active")) || rows[0];
    selected?.focus({ preventScroll: true });
    selected?.scrollIntoView({ block: "nearest" });
  }

  _renderSidebar() {
    this.sidebarEl.hidden = !this.settings.sidebarOpen;
    this.sidebarBackdropEl.hidden = !this.settings.sidebarOpen;
    if (!this.settings.sidebarOpen) return;

    const segs = el("div", { class: "rr-seg", role: "tablist", "aria-label": "Sidebar mode" },
      el("button", {
        type: "button",
        role: "tab",
        "aria-selected": String(this.settings.sidebarTab === "sessions"),
        class: `rr-seg-btn${this.settings.sidebarTab === "sessions" ? " active" : ""}`,
        text: "By session",
        onClick: () => this._groupActivity("sessions"),
      }),
      el("button", {
        type: "button",
        role: "tab",
        "aria-selected": String(this.settings.sidebarTab === "state"),
        class: `rr-seg-btn${this.settings.sidebarTab === "state" ? " active" : ""}`,
        text: "By priority",
        onClick: () => this._groupActivity("state"),
      }),
    );

    setChildren(
      this.sidebarHeadEl,
      segs,
      el("button", {
        type: "button",
        class: "rr-icon-btn sm",
        "data-rr-ctl": "new-session",
        disabled: this.connState !== "connected",
        "aria-label": "New session",
        title: "New session (Ctrl+Alt+N)",
        onClick: () => this._promptNewSession(),
      }, icon("plus", 14)),
    );

    if (this.sidebarFilterInput.value !== this.sidebarFilter) {
      this.sidebarFilterInput.value = this.sidebarFilter;
    }
    this._renderSidebarBody();
  }

  _renderSidebarBody() {
    if (!this.sidebarBodyEl) return;
    const restore = this.sidebarBodyEl.contains(document.activeElement) && document.activeElement.dataset.windowId;
    const q = this.sidebarFilter.trim().toLowerCase();
    const online = this.connState === "connected";
    const host = el("div", { class: "rr-side-host" },
      icon("server", 13), el("span", { class: "rr-sess-name", text: this.hostLabel() }),
      el("span", { class: online ? "rr-muted-sm" : "rr-chip warn", text: online ? "Connected" : "Offline" }));
    const show = nodes => {
      setChildren(this.sidebarBodyEl, host, ...nodes);
      if (restore) this._restoreActivityRow();
    };

    if (this.settings.sidebarTab === "state") {
      const all = this._allWindowSummaries().filter((e) =>
        !q || e.windowLabel.toLowerCase().includes(q) || e.sessionLabel.toLowerCase().includes(q),
      );
      const groups = [
        ["waiting", "Needs you", "warn"],
        ["error", "Error", "danger"],
        ["paused", "Paused", "warn"],
        ["working", "Running", "accent"],
        ["done", "Done", "accent"],
        ["idle", "Idle", "muted"],
      ];
      const nodes = [];
      for (const [stKey, title, tone] of groups) {
        const items = all.filter((e) => e.summary.state === stKey);
        if (!items.length) continue;
        nodes.push(el("div", { class: "rr-side-group-title" },
          el("span", { text: title }),
          el("span", { class: `rr-badge ${tone}`, text: String(items.length) }),
        ));
        for (const e of items) {
          const isFocused = e.windowId === this.activeWindowId && e.sessionId === this.activeSessionId;
          nodes.push(el("button", {
            type: "button",
            "data-window-id": e.windowId,
            class: `rr-state-row${isFocused ? " active" : ""}`,
            onClick: () => this._focusWindow(e.sessionId, e.windowId),
            onContextmenu: (ev) => {
              ev.preventDefault();
              const view = this.views.get(e.sessionId);
              const wins = getSessionWindows(view);
              const wi = wins.findIndex((w) => getWindowId(w) === e.windowId);
              if (wi >= 0) this._openTabContextMenu(ev.clientX, ev.clientY, e.sessionId, wins[wi], wi, wins);
            },
          },
            el("div", { class: "rr-state-top" },
              el("span", { class: "rr-state-name", text: e.windowLabel }),
              e.summary.muted ? icon("bellOff", 11) : null,
            ),
            el("div", { class: "rr-state-sub", text: `${e.sessionLabel}${e.summary.detail ? ` · ${e.summary.detail}` : ""}` }),
          ));
        }
      }
      if (!nodes.length) {
        nodes.push(el("div", { class: "rr-empty-note", text: "No active terminals" }));
      }
      show(nodes);
      return;
    }

    const nodes = [];
    for (let si = 0; si < this.sessions.length; si++) {
      const sess = this.sessions[si];
      const sid = getSessionId(sess);
      const sLabel = resolveSessionLabel(sess, si);
      const view = this.views.get(sid);
      const wins = getSessionWindows(view);
      const matchingWins = wins.filter((w, wi) => !q || sLabel.toLowerCase().includes(q) || this._tabLabel(w, wi).toLowerCase().includes(q));
      if (q && !matchingWins.length && !sLabel.toLowerCase().includes(q)) continue;

      const isActSess = sid === this.activeSessionId;
      nodes.push(el("button", {
        type: "button",
        class: `rr-sess-row${isActSess ? " active" : ""}`,
        "data-session-id": sid,
        onDragover: ev => { if (this.draggedTab) ev.preventDefault(); },
        onDrop: ev => {
          ev.preventDefault();
          const tab = this.draggedTab;
          this.draggedTab = null;
          if (tab && tab.sid !== sid) this._transferWindow(tab.sid, tab.wid, sid);
        },
        onClick: () => this._selectSession(sid),
        onContextmenu: (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this._openSessionContextMenu(ev.clientX, ev.clientY, sess, si);
        },
      },
        icon("server", 13),
        el("span", { class: "rr-sess-name", text: sLabel }),
        el("span", { class: "rr-sess-count", text: String(wins.length) }),
      ));

      for (let wi = 0; wi < wins.length; wi++) {
        const w = wins[wi];
        const wid = getWindowId(w);
        const wLabel = this._tabLabel(w, wi);
        if (q && !sLabel.toLowerCase().includes(q) && !wLabel.toLowerCase().includes(q)) continue;
        const isActWin = isActSess && wid === this.activeWindowId;
        const bids = collectWindowBlocks(w).map((b) => b.block_id).filter(Boolean);
        const sum = this.activity.summarizeWindow(wid, bids);
        nodes.push(el("button", {
          type: "button",
          class: `rr-side-tab${isActWin ? " active" : ""}`,
          "data-window-id": wid,
          onClick: () => this._focusWindow(sid, wid),
          onContextmenu: (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            this._openTabContextMenu(ev.clientX, ev.clientY, sid, w, wi, wins);
          },
        },
          icon("terminal", 12),
          el("span", { class: "rr-side-tab-lbl", text: wLabel }),
          sum.state === "waiting" ? el("span", { class: "rr-dot warn" }) : null,
          sum.state === "error" ? el("span", { class: "rr-dot danger" }) : null,
        ));
      }
    }
    if (!nodes.length) {
      nodes.push(el("div", {
        class: "rr-empty-note",
        text: this.connState === "connected" ? "No sessions yet — click + to create one" : "Not connected",
      }));
    }
    show(nodes);
  }

  _renderStage() {
    const win = this._activeWindow();
    for (const pane of this.panes.values()) {
      if (pane.mounted && !pane._restorePan && (pane.panOverflowX || pane.panOverflowY) && pane.viewportEl) {
        pane.savedPanX = pane.viewportEl.scrollLeft;
        pane.savedPanY = pane.viewportEl.scrollTop;
        pane._restorePan = true;
      }
      pane.mounted = false;
    }

    if (!win) {
      this.rootEl.classList.remove("shared-header");
      this._releaseHiddenRenderers();
      this.floatTrayEl.hidden = true;
      setChildren(this.stageEl, el("div", { class: "rr-stage-empty" },
        el("h3", { text: this.connState === "connected" ? "No active terminal session" : (this.connDetail || "Connecting to Rex…") }),
        this.connState === "connected"
          ? el("button", { type: "button", class: "rr-btn primary", text: "Create Session", onClick: () => this._promptNewSession() })
          : null,
      ));
      return;
    }

    const blocks = collectWindowBlocks(win);
    const blockMap = new Map(blocks.map((b) => [b.block_id, b]));
    if (!this.focusedBlockId || !blockMap.has(this.focusedBlockId)) {
      this.focusedBlockId = win.focused_block_id || blocks[0]?.block_id || null;
    }

    this.activity.markWindowSeen(blocks.map((b) => b.block_id).filter(Boolean));

    // Reconcile server-managed floating layers (authoritative bounds, server dock, and restore overrides!).
    const serverFloatIds = new Set();
    const floatingIds = new Set();
    const floatNodes = [];
    const minimizedChips = [];

    for (const fl of getFloatingLayers(win)) {
      const flBlocks = Array.isArray(fl.blocks) ? fl.blocks : [];
      for (const blk of flBlocks) {
        if (!blk?.block_id) continue;
        serverFloatIds.add(blk.block_id);
        floatingIds.add(blk.block_id);
        const geom = this._ensureFloatGeom(blk.block_id, fl);
        geom.serverManaged = true;
        const isMin = this._isFloatingMinimized(blk.block_id, fl.state);
        if (isMin) {
          minimizedChips.push(this._buildFloatChip(blk.block_id, blk));
        } else {
          floatNodes.push(this._mountFloatingPane(blk, blocks.length, geom));
        }
      }
    }

    // If a previously server-managed floating block was docked back to tiled by Rex, remove stale float cache!
    for (const [bid, geom] of [...this.localFloating.entries()]) {
      if (geom.serverManaged && blockMap.has(bid) && !serverFloatIds.has(bid)) {
        this.localFloating.delete(bid);
      }
    }

    for (const [bid, geom] of this.localFloating.entries()) {
      if (floatingIds.has(bid)) continue;
      const meta = blockMap.get(bid);
      if (!meta) continue;
      floatingIds.add(bid);
      if (geom.minimized) {
        minimizedChips.push(this._buildFloatChip(bid, meta));
      } else {
        floatNodes.push(this._mountFloatingPane(meta, blocks.length, geom));
      }
    }

    const layoutRoot = resolveRenderLayout(win);
    const filteredTiled = this._pruneFloatingFromLayout(layoutRoot, floatingIds);
    const tiledEl = filteredTiled
      ? this._renderLayoutNode(filteredTiled, blocks.length, blockMap)
      : el("div", { class: "rr-stage-empty" }, el("p", { class: "rr-muted-sm", text: "All panes in this tab are floating." }));

    setChildren(this.stageEl, tiledEl, ...floatNodes);

    // Reconcile focus against actually mounted panes so hidden/minimized panes NEVER receive keyboard input (P1-07)!
    const curFocusedPane = this.focusedBlockId ? this.panes.get(this.focusedBlockId) : null;
    if (!curFocusedPane || !curFocusedPane.mounted) {
      const firstMounted = [...this.panes.values()].find((p) => p.mounted);
      this.focusedBlockId = firstMounted ? firstMounted.blockId : null;
    }

    this.floatTrayEl.hidden = minimizedChips.length === 0;
    setChildren(this.floatTrayEl, ...minimizedChips);

    this._releaseHiddenRenderers();
    this._updatePaneHeaders();
    if (
      this.focusedBlockId &&
      (document.activeElement === document.body || document.activeElement === document.documentElement) &&
      !this.modals.isOpen() && !this.palette.isOpen() && !this.ctxMenu.isOpen() && !this.inlineRenameWindowId
    ) {
      this._restoreTerminalFocus();
    }
    queueMicrotask(() => this.fitAllVisiblePanes());
  }

  _pruneFloatingFromLayout(node, floatingIds) {
    if (!node || typeof node !== "object") return null;
    if (node.block_id) return floatingIds.has(node.block_id) ? null : node;
    if (node.block?.block_id) return floatingIds.has(node.block.block_id) ? null : node;
    if (node.split) {
      const before = this._pruneFloatingFromLayout(node.split.before, floatingIds);
      const after = this._pruneFloatingFromLayout(node.split.after, floatingIds);
      if (!before) return after;
      if (!after) return before;
      return { split: { ...node.split, before, after } };
    }
    return node;
  }

  _parseLayerBounds(layerHint) {
    if (!layerHint || typeof layerHint !== "object") return null;
    const stageRect = this.stageEl.getBoundingClientRect();
    const sw = Math.max(420, stageRect.width || 900);
    const sh = Math.max(300, stageRect.height || 600);
    let hx = layerHint.x;
    let hy = layerHint.y;
    let hw = layerHint.width;
    let hh = layerHint.height;
    const b = layerHint.bounds || layerHint.rect;
    if (Array.isArray(b) && b.length >= 4) {
      const norm = b[2] <= 1 && b[3] <= 1;
      hx = norm ? b[0] * sw : b[0];
      hy = norm ? b[1] * sh : b[1];
      hw = norm ? b[2] * sw : b[2];
      hh = norm ? b[3] * sh : b[3];
    } else if (b && typeof b === "object") {
      const bw = Number(b.width ?? b.w);
      const bh = Number(b.height ?? b.h);
      const norm = bw > 0 && bw <= 1 && bh > 0 && bh <= 1;
      hx = norm ? Number(b.x ?? 0) * sw : Number(b.x);
      hy = norm ? Number(b.y ?? 0) * sh : Number(b.y);
      hw = norm ? bw * sw : bw;
      hh = norm ? bh * sh : bh;
    }
    if (!Number.isFinite(hx) && !Number.isFinite(hy) && !Number.isFinite(hw) && !Number.isFinite(hh)) {
      return null;
    }
    const w = Math.min(Math.round(sw * 0.9), Math.max(280, Number.isFinite(hw) ? hw : Math.min(Math.round(sw * 0.62), 560)));
    const h = Math.min(Math.round(sh * 0.9), Math.max(180, Number.isFinite(hh) ? hh : Math.min(Math.round(sh * 0.62), 360)));
    const x = Math.max(8, Math.min(sw - w - 8, Number.isFinite(hx) ? hx : 64));
    const y = Math.max(8, Math.min(sh - h - 8, Number.isFinite(hy) ? hy : 44));
    return { x, y, width: w, height: h };
  }

  _ensureFloatGeom(blockId, layerHint = null) {
    let g = this.localFloating.get(blockId);
    const boundsSig = layerHint ? JSON.stringify(layerHint.bounds || layerHint.rect || [layerHint.x, layerHint.y, layerHint.width, layerHint.height]) : null;
    const serverState = layerHint ? (layerHint.state || "normal") : null;
    if (!g) {
      const stageRect = this.stageEl.getBoundingClientRect();
      const sw = Math.max(420, stageRect.width || 900);
      const sh = Math.max(300, stageRect.height || 600);
      const parsed = this._parseLayerBounds(layerHint);
      const w = parsed ? parsed.width : Math.min(Math.round(sw * 0.62), 560);
      const h = parsed ? parsed.height : Math.min(Math.round(sh * 0.62), 360);
      const offset = (this.localFloating.size % 5) * 26;
      g = {
        x: parsed ? parsed.x : Math.max(8, Math.min(sw - w - 8, 64 + offset)),
        y: parsed ? parsed.y : Math.max(8, Math.min(sh - h - 8, 44 + offset)),
        width: w,
        height: h,
        minimized: false,
        minimizedOverride: undefined,
        serverManaged: false,
        serverBoundsSig: boundsSig,
        serverState,
        z: ++this.nextFloatZ,
      };
      this.localFloating.set(blockId, g);
    } else if (layerHint) {
      // Reconcile cached geometry whenever the authoritative server changes bounds or layer state!
      if (boundsSig !== g.serverBoundsSig) {
        const parsed = this._parseLayerBounds(layerHint);
        if (parsed) {
          g.x = parsed.x;
          g.y = parsed.y;
          g.width = parsed.width;
          g.height = parsed.height;
        }
        g.serverBoundsSig = boundsSig;
      }
      if (serverState !== g.serverState) {
        g.serverState = serverState;
        g.minimizedOverride = undefined;
        g.minimized = serverState === "minimized";
      }
    }
    return g;
  }

  _mountFloatingPane(meta, totalBlocks, geom) {
    const paneEl = this._mountPaneNode(meta, totalBlocks, { floating: true });
    paneEl.style.left = `${Math.round(geom.x)}px`;
    paneEl.style.top = `${Math.round(geom.y)}px`;
    paneEl.style.width = `${Math.round(geom.width)}px`;
    paneEl.style.height = `${Math.round(geom.height)}px`;
    paneEl.style.zIndex = String(geom.z || 25);
    return paneEl;
  }

  _buildFloatChip(blockId, meta) {
    const pane = this.panes.get(blockId);
    const label = sanitizeDisplayText(meta?.label || pane?.liveTitle || meta?.process, "floating pane");
    return el("button", {
      type: "button",
      class: "rr-float-chip",
      "data-float-restore": blockId,
      onClick: () => {
        const g = this._ensureFloatGeom(blockId);
        g.minimized = false;
        g.minimizedOverride = false;
        g.z = ++this.nextFloatZ;
        this.focusedBlockId = blockId;
        this._renderStage();
        this._syncSubscriptions();
        this._restoreTerminalFocus();
      },
    }, icon("float", 12), el("span", { text: label }));
  }

  async _toggleFloatPane(blockId) {
    if (!blockId) return;
    const g = this.localFloating.get(blockId);
    if (g && g.serverManaged) {
      // Dock a server-managed floating block via Rex 1.0.1 `session.move_block` beside a tiled anchor!
      const win = this._activeWindow();
      const tiledAnchor = collectWindowBlocks(win).find((b) => b.block_id && b.block_id !== blockId && b.layerKind !== "floating");
      if (!this.activeSessionId || !tiledAnchor) {
        this._toast("Cannot dock: no tiled pane available in this tab", "warn");
        return;
      }
      try {
        await this._rpc(rexRpc.moveBlock(this.activeSessionId, blockId, tiledAnchor.block_id, "horizontal", "after"));
        this.localFloating.delete(blockId);
        await this._refreshSessionView(this.activeSessionId);
        this._renderAll({ focusTerminal: true });
        this._syncSubscriptions();
      } catch (err) {
        this._toast(`Dock pane unavailable: ${err.message}`, "warn");
      }
      return;
    }
    if (g && !g.serverManaged) {
      this.localFloating.delete(blockId);
    } else if (!g) {
      this._ensureFloatGeom(blockId);
    }
    this._renderStage();
    this._restoreTerminalFocus();
  }

  _minimizeFloatPane(blockId) {
    if (!blockId) return;
    const g = this._ensureFloatGeom(blockId);
    g.minimized = true;
    g.minimizedOverride = true;
    this._renderStage();
  }

  async _newFloatingPane() {
    if (!this.activeSessionId || !this.focusedBlockId) return;
    try {
      const res = await this._rpc(rexRpc.newSplit(this.activeSessionId, this.focusedBlockId, "right"));
      const newBid = res?.block_ids?.[0] || res?.block_id || null;
      await this._refreshSessionView(this.activeSessionId);
      if (newBid) {
        this._ensureFloatGeom(newBid);
        this.focusedBlockId = newBid;
      }
      this._renderAll({ focusTerminal: true });
      this._syncSubscriptions();
    } catch (err) {
      this._toast(`New floating pane failed: ${err.message}`, "crit");
    }
  }

  _renderLayoutNode(node, totalBlocks, blockMap) {
    if (!node || typeof node !== "object") return el("div", { class: "rr-split-empty" });
    if (node.block_id) {
      return this._mountPaneNode(blockMap.get(node.block_id) || node, totalBlocks);
    }
    if (node.block && typeof node.block === "object") {
      return this._mountPaneNode(blockMap.get(node.block.block_id) || node.block, totalBlocks);
    }

    // Canonical Rex 1.0.1 rev-31 binary split node: `{ split: { direction, ratio, before, after } }`.
    if (node.split && typeof node.split === "object") {
      const sp = node.split;
      const axis = sp.direction === "vertical" ? "vertical" : "horizontal";
      const ratio = clampSplitRatio(sp.ratio ?? 0.5);
      const container = el("div", { class: `rr-split axis-${axis}` });
      const slotA = el("div", {
        class: "rr-split-child",
        style: { flexGrow: String(ratio), flexBasis: "0" },
      }, this._renderLayoutNode(sp.before, totalBlocks, blockMap));
      const slotB = el("div", {
        class: "rr-split-child",
        style: { flexGrow: String(1 - ratio), flexBasis: "0" },
      }, this._renderLayoutNode(sp.after, totalBlocks, blockMap));
      container.appendChild(slotA);
      container.appendChild(this._createSplitDivider(axis, container, slotA, slotB, sp));
      container.appendChild(slotB);
      return container;
    }

    // Fallback multi-child array format.
    const children = Array.isArray(node.children) ? node.children : [];
    if (!children.length) return el("div", { class: "rr-split-empty" });
    if (children.length === 1) return this._renderLayoutNode(children[0], totalBlocks, blockMap);

    const axis = (node.axis === "vertical" || node.direction === "vertical") ? "vertical" : "horizontal";
    const ratios = Array.isArray(node.ratios) && node.ratios.length === children.length
      ? node.ratios
      : children.map(() => 1 / children.length);

    const container = el("div", { class: `rr-split axis-${axis}` });
    const slots = children.map((ch, idx) => el("div", {
      class: "rr-split-child",
      style: { flexGrow: String(Math.max(0.1, Number(ratios[idx]) || 1)), flexBasis: "0" },
    }, this._renderLayoutNode(ch, totalBlocks, blockMap)));
    slots.forEach((slot, idx) => {
      container.appendChild(slot);
      if (idx < slots.length - 1) {
        container.appendChild(this._createSplitDivider(axis, container, slot, slots[idx + 1], null));
      }
    });
    return container;
  }

  _createSplitDivider(axis, container, slotA, slotB, splitObj) {
    return el("div", {
      class: `rr-divider axis-${axis}`,
      role: "separator",
      "aria-orientation": axis === "horizontal" ? "vertical" : "horizontal",
      title: "Drag to resize · Double-click to split equally",
      onDblclick: () => {
        const half = (Number(slotA.style.flexGrow) + Number(slotB.style.flexGrow)) / 2;
        slotA.style.flexGrow = slotB.style.flexGrow = String(half);
        this.fitAllVisiblePanes();
        if (!splitObj || !this.activeSessionId) return;
        splitObj.ratio = 0.5;
        const rpc = rexRpc.resizePane(this.activeSessionId, splitObj, 0.5);
        if (rpc) this._rpc(rpc).catch(() => this._toast("Could not save equal split", "warn"));
      },
      onPointerdown: (ev) => {
        if (ev.button !== 0) return;
        ev.preventDefault();
        const target = ev.currentTarget;
        try { target.setPointerCapture(ev.pointerId); } catch {}
        const rect = container.getBoundingClientRect();
        const startPos = axis === "horizontal" ? ev.clientX : ev.clientY;
        const totalPx = Math.max(1, axis === "horizontal" ? rect.width : rect.height);
        const a0 = Number(slotA.style.flexGrow) || 0.5;
        const b0 = Number(slotB.style.flexGrow) || 0.5;
        const sum = a0 + b0;
        let fitRaf = 0;

        const onMove = (mv) => {
          const delta = ((axis === "horizontal" ? mv.clientX : mv.clientY) - startPos) / totalPx;
          const nextRatio = clampSplitRatio((a0 + delta * sum) / sum);
          slotA.style.flexGrow = String(nextRatio * sum);
          slotB.style.flexGrow = String((1 - nextRatio) * sum);
          if (splitObj) splitObj.ratio = nextRatio;
          if (!fitRaf) {
            fitRaf = requestAnimationFrame(() => {
              fitRaf = 0;
              this.fitAllVisiblePanes();
            });
          }
        };
        const onUp = () => {
          target.removeEventListener("pointermove", onMove);
          target.removeEventListener("pointerup", onUp);
          target.removeEventListener("pointercancel", onUp);
          if (fitRaf) { cancelAnimationFrame(fitRaf); fitRaf = 0; }
          this.fitAllVisiblePanes();
          const finalRatio = clampSplitRatio((Number(slotA.style.flexGrow) || 0.5) / sum);
          if (splitObj && Number(slotA.style.flexGrow) !== a0) {
            splitObj.ratio = finalRatio;
            if (this.activeSessionId) {
              const rpc = rexRpc.resizePane(this.activeSessionId, splitObj, finalRatio);
              if (rpc) this._rpc(rpc).catch(() => {});
            }
          }
        };
        target.addEventListener("pointermove", onMove);
        target.addEventListener("pointerup", onUp);
        target.addEventListener("pointercancel", onUp);
      },
    });
  }

  _createPaneRecord(blockId) {
    const handle = this.wasm.createTerminal(80, 24, this.settings.scrollback || 20_000);
    const canvas = el("canvas", { class: "rr-pane-canvas" });
    const headerEl = el("div", { class: "rr-pane-header" });
    const copyChipEl = el("div", { class: "rr-copy-chip", hidden: true });
    const linkTipEl = el("div", { class: "rr-link-tip", hidden: true });
    const findBarEl = this._buildFindBar(blockId);
    const floatResizeEl = el("div", {
      class: "rr-float-resize",
      title: "Drag to resize floating pane",
      hidden: true,
    });
    const spacerEl = el("div", { class: "rr-pane-spacer" }, canvas);
    const viewportEl = el("div", { class: "rr-pane-viewport" }, spacerEl);
    const canvasWrap = el("div", { class: "rr-pane-body" }, viewportEl, copyChipEl, linkTipEl, findBarEl);
    const paneEl = el("section", {
      class: "rr-pane",
      "data-block-id": blockId,
      onMousedown: () => {
        if (this.localFloating.has(blockId)) {
          const g = this.localFloating.get(blockId);
          g.z = ++this.nextFloatZ;
          paneEl.style.zIndex = String(g.z);
        }
        this._focusBlock(blockId);
      },
      onContextmenu: (ev) => {
        if (ev.shiftKey) return;
        ev.preventDefault();
        ev.stopPropagation();
        this._focusBlock(blockId);
        this._openPaneContextMenu(ev.clientX, ev.clientY, blockId);
      },
    }, headerEl, canvasWrap, floatResizeEl);

    const rec = {
      blockId,
      handle,
      el: paneEl,
      headerEl,
      canvasWrap,
      viewportEl,
      spacerEl,
      canvas,
      copyChipEl,
      linkTipEl,
      findBarEl,
      floatResizeEl,
      canvasAbort: null,
      canvasUsed: false,
      renderer: null,
      mounted: false,
      floating: false,
      dirty: true,
      syncOutput: false,
      syncLatched: false,
      syncTimer: 0,
      hydrated: false,
      hydrating: false,
      liveTitle: "",
      cols: 80,
      rows: 24,
      panOverflowX: false,
      panOverflowY: false,
      panFollowBottom: true,
      _progScrollTop: -1,
      _lastScrollTop: 0,
      _lastCursorX: -1,
      savedPanX: 0,
      savedPanY: 0,
      _restorePan: false,
      _geomGen: 0,
      _pendingResizeSig: "",
      selecting: false,
      mouseBtnDown: -1,
      selAnchor: null,
      _headerSig: "",
    };

    viewportEl.addEventListener("scroll", () => {
      if (!rec.renderer) return;
      const maxY = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight);
      const topChanged = Math.abs(viewportEl.scrollTop - rec._lastScrollTop) >= 1;
      const isProgY = rec._progScrollTop >= 0 && Math.abs(viewportEl.scrollTop - rec._progScrollTop) <= 2;
      rec._progScrollTop = -1;
      if (topChanged && !isProgY) {
        const tol = Math.max(24, (rec.renderer.cellCssH || 16) * 1.5);
        rec.panFollowBottom = maxY <= 0 || (maxY - viewportEl.scrollTop) <= tol;
      }
      rec._lastScrollTop = viewportEl.scrollTop;
      rec.savedPanX = viewportEl.scrollLeft;
      rec.savedPanY = viewportEl.scrollTop;
      if (rec.renderer.setPanOffset(viewportEl.scrollLeft, viewportEl.scrollTop)) {
        if (rec.linkTipEl && !rec.linkTipEl.hidden) rec.linkTipEl.hidden = true;
        rec.dirty = true;
      }
    }, { passive: true });

    this._bindFloatingControls(rec);
    this._bindCanvasMouse(rec);
    this.panes.set(blockId, rec);
    return rec;
  }

  _bindFloatingControls(pane) {
    // Drag floating pane by header (ignoring clicks on buttons inside the header).
    pane.headerEl.addEventListener("pointerdown", (ev) => {
      if (!pane.floating || ev.button !== 0) return;
      if (ev.target.closest("button, input, select")) return;
      ev.preventDefault();
      const target = pane.headerEl;
      try { target.setPointerCapture(ev.pointerId); } catch {}
      const geom = this._ensureFloatGeom(pane.blockId);
      geom.z = ++this.nextFloatZ;
      pane.el.style.zIndex = String(geom.z);
      const startX = ev.clientX;
      const startY = ev.clientY;
      const origX = geom.x;
      const origY = geom.y;

      const onMove = (mv) => {
        const sr = this.stageEl.getBoundingClientRect();
        const maxX = Math.max(8, sr.width - geom.width - 8);
        const maxY = Math.max(8, sr.height - geom.height - 8);
        geom.x = Math.max(8, Math.min(maxX, origX + (mv.clientX - startX)));
        geom.y = Math.max(8, Math.min(maxY, origY + (mv.clientY - startY)));
        pane.el.style.left = `${Math.round(geom.x)}px`;
        pane.el.style.top = `${Math.round(geom.y)}px`;
      };
      const onUp = () => {
        target.removeEventListener("pointermove", onMove);
        target.removeEventListener("pointerup", onUp);
        target.removeEventListener("pointercancel", onUp);
      };
      target.addEventListener("pointermove", onMove);
      target.addEventListener("pointerup", onUp);
      target.addEventListener("pointercancel", onUp);
    });

    // SE corner resize handle for floating panes.
    pane.floatResizeEl.addEventListener("pointerdown", (ev) => {
      if (!pane.floating || ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      const target = pane.floatResizeEl;
      try { target.setPointerCapture(ev.pointerId); } catch {}
      const geom = this._ensureFloatGeom(pane.blockId);
      const startX = ev.clientX;
      const startY = ev.clientY;
      const origW = geom.width;
      const origH = geom.height;
      let fitRaf = 0;

      const onMove = (mv) => {
        const sr = this.stageEl.getBoundingClientRect();
        const maxW = Math.max(280, sr.width - geom.x - 8);
        const maxH = Math.max(180, sr.height - geom.y - 8);
        geom.width = Math.max(280, Math.min(maxW, origW + (mv.clientX - startX)));
        geom.height = Math.max(180, Math.min(maxH, origH + (mv.clientY - startY)));
        pane.el.style.width = `${Math.round(geom.width)}px`;
        pane.el.style.height = `${Math.round(geom.height)}px`;
        if (!fitRaf) {
          fitRaf = requestAnimationFrame(() => {
            fitRaf = 0;
            this.fitAllVisiblePanes();
          });
        }
      };
      const onUp = () => {
        target.removeEventListener("pointermove", onMove);
        target.removeEventListener("pointerup", onUp);
        target.removeEventListener("pointercancel", onUp);
        if (fitRaf) { cancelAnimationFrame(fitRaf); fitRaf = 0; }
        this.fitAllVisiblePanes();
      };
      target.addEventListener("pointermove", onMove);
      target.addEventListener("pointerup", onUp);
      target.addEventListener("pointercancel", onUp);
    });
  }

  _swapPaneCanvas(pane) {
    pane.canvasAbort?.abort();
    const fresh = el("canvas", { class: "rr-pane-canvas" });
    pane.canvas.replaceWith(fresh);
    pane.canvas = fresh;
    pane.canvasUsed = false;
    this._bindCanvasMouse(pane);
    return fresh;
  }

  _fallbackPaneToCanvas2D(pane) {
    if (!pane || !pane.mounted) return;
    pane.renderer?.dispose();
    pane.renderer = null;
    const canvas = this._swapPaneCanvas(pane);
    pane.canvasUsed = true;
    pane.renderer = new Canvas2DTerminalRenderer(canvas, {
      theme: this._currentTheme(),
      fontFamily: this.settings.fontFamily,
      fontSize: this.settings.fontSize,
      lineHeight: this.settings.lineHeight,
      padding: this.settings.padding,
    });
    pane.dirty = true;
    if (pane.hydrating) {
      this._syncForeignPaneViewport(pane);
    } else {
      this.fitAllVisiblePanes();
    }
  }

  _attachRenderer(pane) {
    // Always swap in a fresh <canvas> if a context was EVER acquired on this element
    // (including after _releaseHiddenRenderers() called WEBGL_lose_context -> R2-P1-1 / P1-05!).
    if (pane.renderer) {
      pane.renderer.dispose();
      pane.renderer = null;
      this._swapPaneCanvas(pane);
    } else if (pane.canvasUsed) {
      this._swapPaneCanvas(pane);
    }
    const theme = this._currentTheme();
    const opts = {
      theme,
      fontFamily: this.settings.fontFamily,
      fontSize: this.settings.fontSize,
      lineHeight: this.settings.lineHeight,
      padding: this.settings.padding,
    };
    if (this.settings.renderer !== "canvas2d") {
      try {
        const activeCanvas = pane.canvas;
        pane.canvasUsed = true;
        pane.renderer = new WebGL2TerminalRenderer(activeCanvas, opts);
        activeCanvas.addEventListener("webglcontextlost", (ev) => {
          ev.preventDefault();
          if (pane.canvas === activeCanvas && !this.slotClosed) {
            this._fallbackPaneToCanvas2D(pane);
          }
        }, { once: true, signal: pane.canvasAbort?.signal });
        return;
      } catch {
        this._swapPaneCanvas(pane);
      }
    }
    pane.canvasUsed = true;
    pane.renderer = new Canvas2DTerminalRenderer(pane.canvas, opts);
  }

  _mountPaneNode(meta, totalBlocks, { floating = false } = {}) {
    const bid = meta.block_id;
    let pane = this.panes.get(bid);
    if (!pane) pane = this._createPaneRecord(bid);
    if (!pane.renderer) this._attachRenderer(pane);
    pane.mounted = true;
    pane.floating = floating;
    pane.el.classList.toggle("floating", floating);
    pane.el.classList.toggle("single", totalBlocks <= 1 && !floating);
    pane.floatResizeEl.hidden = !floating;
    if (!floating) {
      // Clear any stale floating geometry when docking a pane back into the tiled tree.
      pane.el.style.left = "";
      pane.el.style.top = "";
      pane.el.style.width = "";
      pane.el.style.height = "";
      pane.el.style.zIndex = "";
    }
    pane.dirty = true;
    return pane.el;
  }

  _bindCanvasMouse(pane) {
    pane.canvasAbort?.abort();
    const ac = new AbortController();
    pane.canvasAbort = ac;
    const { signal } = ac;
    const canvas = pane.canvas;

    canvas.addEventListener("mousedown", (ev) => {
      if (!pane.renderer || !this.wasm) return;
      ev.preventDefault();
      this._focusBlock(pane.blockId);
      const rect = canvas.getBoundingClientRect();
      const { row, col } = pane.renderer.pointToCell(ev.clientX - rect.left, ev.clientY - rect.top);

      if (ev.button === 0 && (ev.ctrlKey || ev.metaKey)) {
        const link = this.wasm.hyperlinkAt(pane.handle, row, col);
        if (link && isSafeTerminalLink(link)) {
          this._openTerminalLink(link);
          return;
        }
      }

      if (ev.button === 0 && this._isCopyMode(pane)) {
        this._resetInput();
        this.wasm.exitCopyMode(pane.handle);
        this._updateCopyChip(pane);
        pane.dirty = true;
        return;
      }

      const cm = this.wasm.cursorAndModes(pane.handle);
      const mouseTracking = (cm.modes & (MODE_MOUSE_X10 | MODE_MOUSE_BUTTON | MODE_MOUSE_ANY)) !== 0;
      if (mouseTracking && !ev.shiftKey && ev.button <= 2) {
        pane.mouseBtnDown = ev.button;
        this._sendMouseSgr(pane.blockId, ev.button, col + 1, row + 1, true, cm.modes);
        return;
      }

      if (ev.button !== 0) return;
      pane.selecting = true;
      pane.selAnchor = { row, col };
      this.wasm.clearSelection(pane.handle);
      pane.dirty = true;
    }, { signal });

    canvas.addEventListener("mousemove", (ev) => {
      if (!pane.renderer || !this.wasm) return;
      const rect = canvas.getBoundingClientRect();
      const { row, col } = pane.renderer.pointToCell(ev.clientX - rect.left, ev.clientY - rect.top);

      if (pane.selecting && pane.selAnchor) {
        this.wasm.setSelection(pane.handle, pane.selAnchor.row, pane.selAnchor.col, row, col, ev.altKey ? 2 : 0);
        pane.dirty = true;
        return;
      }

      // Hover URL preview tooltip for OSC 8 links (ALWAYS evaluated even under ?1003h mouse tracking, sanitized!).
      const link = this.wasm.hyperlinkAt(pane.handle, row, col);
      if (link && isSafeTerminalLink(link)) {
        const warn = hasEmbeddedCredentials(link) ? "⚠ " : "";
        pane.linkTipEl.textContent = `${warn}${sanitizeDisplayText(link)} (Ctrl+Click to open)`;
        pane.linkTipEl.hidden = false;
        canvas.style.cursor = (ev.ctrlKey || ev.metaKey) ? "pointer" : "text";
      } else if (!pane.linkTipEl.hidden) {
        pane.linkTipEl.hidden = true;
        canvas.style.cursor = "text";
      }

      const cm = this.wasm.cursorAndModes(pane.handle);
      if (!ev.shiftKey && !this._isCopyMode(pane)) {
        if ((cm.modes & MODE_MOUSE_ANY) !== 0) {
          const btn = pane.mouseBtnDown >= 0 ? 32 + pane.mouseBtnDown : 35;
          this._sendMouseSgr(pane.blockId, btn, col + 1, row + 1, true, cm.modes);
          return;
        }
        if ((cm.modes & MODE_MOUSE_BUTTON) !== 0 && pane.mouseBtnDown >= 0) {
          this._sendMouseSgr(pane.blockId, 32 + pane.mouseBtnDown, col + 1, row + 1, true, cm.modes);
          return;
        }
      }
    }, { signal });

    canvas.addEventListener("mouseleave", () => {
      if (!pane.linkTipEl.hidden) {
        pane.linkTipEl.hidden = true;
        canvas.style.cursor = "text";
      }
    }, { signal });

    window.addEventListener("mouseup", (ev) => {
      if (pane.mouseBtnDown >= 0 && pane.renderer && this.wasm) {
        const cm = this.wasm.cursorAndModes(pane.handle);
        const rect = canvas.getBoundingClientRect();
        const { row, col } = pane.renderer.pointToCell(ev.clientX - rect.left, ev.clientY - rect.top);
        this._sendMouseSgr(pane.blockId, pane.mouseBtnDown, col + 1, row + 1, false, cm.modes);
        pane.mouseBtnDown = -1;
      }
      if (!pane.selecting) return;
      pane.selecting = false;
      if (this.settings.copyOnSelect && this.wasm) {
        const text = this.wasm.selectedText(pane.handle);
        if (text) this._writeClipboard(text);
      }
    }, { signal });

    canvas.addEventListener("wheel", (ev) => {
      if (!this.wasm) return;
      const vp = pane.viewportEl;
      const maxY = vp ? Math.max(0, vp.scrollHeight - vp.clientHeight) : 0;
      const maxX = vp ? Math.max(0, vp.scrollWidth - vp.clientWidth) : 0;
      if (vp && (maxY > 0 || maxX > 0)) {
        const ch = pane.renderer?.cellCssH || 16;
        const scale = ev.deltaMode === 1 ? ch : (ev.deltaMode === 2 ? (vp.clientHeight || 300) : 1);
        const dx = (ev.deltaX || (ev.shiftKey ? ev.deltaY : 0)) * scale;
        const dy = (ev.shiftKey ? 0 : ev.deltaY) * scale;
        let panned = false;
        if (maxX > 0 && dx !== 0) {
          const nextL = Math.max(0, Math.min(maxX, vp.scrollLeft + dx));
          if (Math.abs(nextL - vp.scrollLeft) >= 0.5) {
            vp.scrollLeft = nextL;
            panned = true;
          }
        }
        if (maxY > 0 && dy !== 0) {
          const scrollbackOff = this.wasm.viewportOffset ? this.wasm.viewportOffset(pane.handle) : 0;
          const returnFromScrollback = dy > 0 && scrollbackOff > 0 && vp.scrollTop <= 0.5;
          const canPanDown = !returnFromScrollback && dy > 0 && vp.scrollTop < maxY - 0.5;
          const canPanUp = dy < 0 && vp.scrollTop > 0.5;
          if (canPanDown || canPanUp) {
            const nextT = Math.max(0, Math.min(maxY, vp.scrollTop + dy));
            vp.scrollTop = nextT;
            pane._progScrollTop = -1;
            const tol = Math.max(24, ch * 1.5);
            pane.panFollowBottom = (maxY - nextT) <= tol;
            panned = true;
          }
        }
        if (panned) {
          ev.preventDefault();
          pane._lastScrollTop = vp.scrollTop;
          pane.savedPanX = vp.scrollLeft;
          pane.savedPanY = vp.scrollTop;
          pane.renderer?.setPanOffset?.(vp.scrollLeft, vp.scrollTop);
          if (pane.linkTipEl && !pane.linkTipEl.hidden) pane.linkTipEl.hidden = true;
          pane.dirty = true;
          return;
        }
        if (ev.deltaY === 0 || (ev.shiftKey && maxX > 0)) {
          ev.preventDefault();
          return;
        }
      }
      if (ev.deltaY === 0) {
        ev.preventDefault();
        return;
      }
      ev.preventDefault();
      const cm = this.wasm.cursorAndModes(pane.handle);
      const mouseTracking = (cm.modes & (MODE_MOUSE_X10 | MODE_MOUSE_BUTTON | MODE_MOUSE_ANY)) !== 0;
      if (mouseTracking && !ev.shiftKey && !this._isCopyMode(pane)) {
        const rect = canvas.getBoundingClientRect();
        const { row, col } = pane.renderer.pointToCell(ev.clientX - rect.left, ev.clientY - rect.top);
        const btn = ev.deltaY < 0 ? 64 : 65;
        this._sendMouseSgr(pane.blockId, btn, col + 1, row + 1, true, cm.modes);
        return;
      }
      const lines = ev.deltaY < 0 ? -3 : 3;
      this.wasm.scrollLines(pane.handle, lines);
      pane.dirty = true;
    }, { passive: false, signal });

    // Single-finger touch scrolling & inertia for iOS Safari / Android mobile browsers:
    // pans oversized foreign-owned viewports (2D), seamlessly transitions into WASM scrollback
    // history or SGR mouse-wheel events for full-screen TUIs, preserves 2-finger pinch-zoom,
    // and keeps quick taps focusing the IME input to open the mobile keyboard.
    const touch = {
      active: false,
      moved: false,
      stoppedInertia: false,
      startX: 0,
      startY: 0,
      lastX: 0,
      lastY: 0,
      lastTime: 0,
      vx: 0,
      vy: 0,
      accumY: 0,
      inertiaRaf: 0,
    };
    const stopInertia = () => {
      if (touch.inertiaRaf) {
        cancelAnimationFrame(touch.inertiaRaf);
        touch.inertiaRaf = 0;
      }
    };
    signal.addEventListener("abort", stopInertia, { once: true });

    const applyTouchDelta = (scrollDx, scrollDy, clientX, clientY, { coasting = false } = {}) => {
      if (!this.wasm || !pane.renderer) return false;
      const vp = pane.viewportEl;
      const maxY = vp ? Math.max(0, vp.scrollHeight - vp.clientHeight) : 0;
      const maxX = vp ? Math.max(0, vp.scrollWidth - vp.clientWidth) : 0;
      const ch = pane.renderer.cellCssH || 16;
      let pannedX = false;
      let panned = false;
      let moved = false;
      let remY = scrollDy;

      const panVertical = (deltaY) => {
        if (!vp || maxY <= 0 || deltaY === 0) return deltaY;
        const prevT = vp.scrollTop;
        const nextT = Math.max(0, Math.min(maxY, prevT + deltaY));
        const consumed = nextT - prevT;
        if (Math.abs(consumed) >= 0.5) {
          vp.scrollTop = nextT;
          pane._progScrollTop = -1;
          const tol = Math.max(24, ch * 1.5);
          pane.panFollowBottom = (maxY - nextT) <= tol;
          panned = true;
        }
        return deltaY - consumed;
      };

      if (vp && maxX > 0 && scrollDx !== 0) {
        const nextL = Math.max(0, Math.min(maxX, vp.scrollLeft + scrollDx));
        if (Math.abs(nextL - vp.scrollLeft) >= 0.5) {
          vp.scrollLeft = nextL;
          pannedX = true;
          panned = true;
        }
      }
      if (!pannedX && scrollDx !== 0) touch.vx = 0;

      const scrollbackOff = this.wasm.viewportOffset ? this.wasm.viewportOffset(pane.handle) : 0;
      const returnFromScrollback = scrollDy > 0 && scrollbackOff > 0 && (!vp || vp.scrollTop <= 0.5);
      if (!returnFromScrollback) {
        remY = panVertical(scrollDy);
      }

      if (remY !== 0) {
        touch.accumY += remY;
        const steps = Math.trunc(touch.accumY / ch);
        if (steps !== 0) {
          touch.accumY -= steps * ch;
          const cm = this.wasm.cursorAndModes(pane.handle);
          const mouseTracking = (cm.modes & (MODE_MOUSE_X10 | MODE_MOUSE_BUTTON | MODE_MOUSE_ANY)) !== 0;
          if (mouseTracking && !this._isCopyMode(pane)) {
            const rect = canvas.getBoundingClientRect();
            const { row, col } = pane.renderer.pointToCell(clientX - rect.left, clientY - rect.top);
            const btn = steps < 0 ? 64 : 65;
            const count = Math.min(coasting ? 3 : 8, Math.abs(steps));
            for (let i = 0; i < count; i++) {
              this._sendMouseSgr(pane.blockId, btn, col + 1, row + 1, true, cm.modes);
            }
            moved = true;
          } else {
            const beforeOff = this.wasm.viewportOffset ? this.wasm.viewportOffset(pane.handle) : -1;
            this.wasm.scrollLines(pane.handle, steps);
            pane.dirty = true;
            const afterOff = this.wasm.viewportOffset ? this.wasm.viewportOffset(pane.handle) : -1;
            if (beforeOff !== afterOff) moved = true;
            if (returnFromScrollback && afterOff === 0 && beforeOff >= 0 && steps > beforeOff && maxY > 0) {
              // Carry leftover positive swipe distance right into foreign-viewport downward pan!
              panVertical((steps - beforeOff) * ch + touch.accumY);
              touch.accumY = 0;
            } else if (beforeOff === afterOff) {
              touch.vy = 0;
            }
          }
        } else if (Math.abs(remY) > 0) {
          moved = true;
        }
      }

      if (panned && vp) {
        pane._lastScrollTop = vp.scrollTop;
        pane.savedPanX = vp.scrollLeft;
        pane.savedPanY = vp.scrollTop;
        pane.renderer.setPanOffset?.(vp.scrollLeft, vp.scrollTop);
        if (pane.linkTipEl && !pane.linkTipEl.hidden) pane.linkTipEl.hidden = true;
        pane.dirty = true;
        moved = true;
      }
      return moved;
    };

    canvas.addEventListener("touchstart", (ev) => {
      const wasCoasting = Boolean(touch.inertiaRaf);
      stopInertia();
      if (ev.touches.length !== 1) {
        touch.active = false;
        touch.stoppedInertia = false;
        return;
      }
      const t = ev.touches[0];
      touch.active = true;
      touch.moved = false;
      touch.stoppedInertia = wasCoasting;
      touch.startX = t.clientX;
      touch.startY = t.clientY;
      touch.lastX = t.clientX;
      touch.lastY = t.clientY;
      touch.lastTime = performance.now();
      touch.vx = 0;
      touch.vy = 0;
      touch.accumY = 0;
    }, { passive: true, signal });

    canvas.addEventListener("touchmove", (ev) => {
      if (!touch.active || !this.wasm || !pane.renderer) return;
      if (ev.touches.length !== 1) {
        touch.active = false;
        return;
      }
      const t = ev.touches[0];
      if (!touch.moved && Math.hypot(t.clientX - touch.startX, t.clientY - touch.startY) < 6) {
        return;
      }
      touch.moved = true;
      if (ev.cancelable) ev.preventDefault();
      const now = performance.now();
      const dt = Math.max(4, now - touch.lastTime);
      const scrollDx = touch.lastX - t.clientX;
      const scrollDy = touch.lastY - t.clientY;
      const instVx = Math.max(-4, Math.min(4, scrollDx / dt));
      const instVy = Math.max(-4, Math.min(4, scrollDy / dt));
      touch.vx = touch.vx * 0.4 + instVx * 0.6;
      touch.vy = touch.vy * 0.4 + instVy * 0.6;
      touch.lastX = t.clientX;
      touch.lastY = t.clientY;
      touch.lastTime = now;
      applyTouchDelta(scrollDx, scrollDy, t.clientX, t.clientY);
    }, { passive: false, signal });

    canvas.addEventListener("touchend", () => {
      if (!touch.active) return;
      touch.active = false;
      if (!touch.moved) {
        if (!touch.stoppedInertia) this._focusBlock(pane.blockId);
        return;
      }
      if ((performance.now() - touch.lastTime) < 100 && Math.hypot(touch.vx, touch.vy) > 0.15) {
        let prevTs = performance.now();
        const cx = touch.lastX;
        const cy = touch.lastY;
        const coast = (ts) => {
          if (!this.active || this.slotClosed || !pane.mounted || signal.aborted) {
            touch.inertiaRaf = 0;
            return;
          }
          const dt = Math.min(32, Math.max(1, ts - prevTs));
          prevTs = ts;
          const moved = applyTouchDelta(touch.vx * dt, touch.vy * dt, cx, cy, { coasting: true });
          const decay = Math.pow(0.92, dt / 16);
          touch.vx *= decay;
          touch.vy *= decay;
          if (moved && Math.hypot(touch.vx, touch.vy) >= 0.04) {
            touch.inertiaRaf = requestAnimationFrame(coast);
          } else {
            touch.inertiaRaf = 0;
          }
        };
        touch.inertiaRaf = requestAnimationFrame(coast);
      }
    }, { passive: true, signal });

    canvas.addEventListener("touchcancel", () => {
      touch.active = false;
      stopInertia();
    }, { passive: true, signal });
  }

  _openTerminalLink(link) {
    if (!isSafeTerminalLink(link)) return;
    if (hasEmbeddedCredentials(link)) {
      this.modals.openConfirm({
        title: "Open link with embedded credentials?",
        message: `This URL includes username/password fields that can disguise its real destination:\n${sanitizeDisplayText(link)}`,
        cancelLabel: "Cancel",
        confirmLabel: "Open anyway",
        danger: true,
        onConfirm: () => window.open(link, "_blank", "noopener,noreferrer"),
        onClose: () => this._restoreTerminalFocus(),
      });
      return;
    }
    window.open(link, "_blank", "noopener,noreferrer");
  }

  _sendMouseSgr(blockId, button, col1, row1, pressed, modes) {
    if (modes & MODE_MOUSE_SGR) {
      this._sendPtyInput(blockId, `\x1b[<${button};${col1};${row1}${pressed ? "M" : "m"}`, { follow: false });
    }
  }

  _buildFindBar(blockId) {
    const input = el("input", {
      type: "text",
      class: "rr-find-input",
      placeholder: "Find in scrollback…",
      "aria-label": "Find in terminal scrollback",
    });
    const countEl = el("span", { class: "rr-find-count", text: "" });
    let caseSensitive = false;
    let copySearchMode = false;
    let copySearchForward = true;
    let lastTotal = 0;

    const caseBtn = el("button", {
      type: "button",
      class: "rr-icon-btn xs",
      "aria-label": "Match case",
      "aria-pressed": "false",
      title: "Match case",
      text: "Aa",
      onClick: () => {
        caseSensitive = !caseSensitive;
        caseBtn.classList.toggle("active", caseSensitive);
        caseBtn.setAttribute("aria-pressed", String(caseSensitive));
        runSearch();
      },
    });

    const formatCount = (cur, total, truncated) => {
      if (!total) return "0/0";
      return `${cur + 1}/${total}${truncated ? "+" : ""}`;
    };

    const runSearch = () => {
      const pane = this.panes.get(blockId);
      if (!pane || !this.wasm) return;
      const q = input.value;
      if (!q) {
        lastTotal = 0;
        this.wasm.clearSearch(pane.handle);
        countEl.textContent = "";
      } else {
        const total = this.wasm.search(pane.handle, q, caseSensitive);
        lastTotal = total;
        const cur = this.wasm.searchCurrent(pane.handle);
        const trunc = this.wasm.searchTruncated(pane.handle);
        countEl.textContent = formatCount(cur, total, trunc);
      }
      if (this._isCopyMode(pane) && (pane.panOverflowY || pane.panOverflowX)) {
        this._followForeignPaneCursor(pane, { revealCursor: true });
      }
      pane.dirty = true;
    };

    const step = (forward) => {
      const pane = this.panes.get(blockId);
      if (!pane || !this.wasm || !lastTotal) return;
      const idx = this.wasm.searchStep(pane.handle, forward);
      const trunc = this.wasm.searchTruncated(pane.handle);
      if (idx >= 0) countEl.textContent = formatCount(idx, lastTotal, trunc);
      if (this._isCopyMode(pane) && (pane.panOverflowY || pane.panOverflowX)) {
        this._followForeignPaneCursor(pane, { revealCursor: true });
      }
      pane.dirty = true;
    };

    const close = (keepHighlights = false) => {
      bar.hidden = true;
      copySearchMode = false;
      const pane = this.panes.get(blockId);
      if (pane && this.wasm && !keepHighlights && !this._isCopyMode(pane)) {
        this.wasm.clearSearch(pane.handle);
        pane.dirty = true;
      }
      this._restoreTerminalFocus();
    };

    input.addEventListener("input", runSearch);

    const bar = el("div", { class: "rr-find-bar", hidden: true },
      input,
      countEl,
      caseBtn,
      el("button", { type: "button", class: "rr-icon-btn xs", "aria-label": "Previous match", onClick: () => step(false) }, icon("chevronLeft", 12)),
      el("button", { type: "button", class: "rr-icon-btn xs", "aria-label": "Next match", onClick: () => step(true) }, icon("chevronRight", 12)),
      el("button", { type: "button", class: "rr-icon-btn xs", "aria-label": "Close find bar", onClick: () => close(false) }, icon("close", 12)),
    );

    bar._escape = () => close(copySearchMode);
    // Bind Escape on the entire Find Bar container so focus on Aa/Prev/Next never breaks Escape.
    bar.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Escape") {
        ev.preventDefault();
        bar._escape();
      } else if (ev.key === "Enter" && ev.target === input) {
        ev.preventDefault();
        if (copySearchMode) {
          // `runSearch()` already set direction and placed Copy Mode cursor directly on Match 0 (F-2-3)!
          runSearch();
          close(true);
        } else {
          step(!ev.shiftKey);
        }
      }
    });

    bar._open = ({ copySearch = false, forward = true } = {}) => {
      copySearchMode = copySearch;
      copySearchForward = forward;
      const pane = this.panes.get(blockId);
      if (copySearch && pane && this.wasm) {
        this.wasm.setCopySearchDir(pane.handle, forward);
      }
      input.placeholder = copySearch
        ? (forward ? "Copy search forward (/)…" : "Copy search backward (?)…")
        : "Find in scrollback…";
      bar.hidden = false;
      if (input.value) runSearch();
      input.focus();
      input.select();
    };
    bar._input = input;
    return bar;
  }

  _openFindBar(blockId = this.focusedBlockId, opts = {}) {
    const pane = blockId ? this.panes.get(blockId) : null;
    if (!pane) return;
    pane.findBarEl._open(opts);
  }

  _toggleHeaders() {
    this.revealHeaders = !this.revealHeaders;
    this.rootEl.classList.toggle("reveal-headers", this.revealHeaders);
    this._updatePaneHeaders();
    this._scheduleFit();
    this._restoreTerminalFocus();
  }

  _updatePaneHeaders() {
    const win = this._activeWindow();
    const blocks = collectWindowBlocks(win);
    const byId = new Map(blocks.map((b) => [b.block_id, b]));
    const multi = blocks.length > 1;
    const zoomedId = getZoomedBlockId(win);

    for (const [bid, pane] of this.panes.entries()) {
      const meta = byId.get(bid);
      const isFocused = bid === this.focusedBlockId;
      pane.el.classList.toggle("focused", isFocused);
      const foreignOwner = Boolean(meta?.owner && this.myClientId && meta.owner !== this.myClientId);
      const failedMsg = this.failedBlocks.get(bid) || null;
      const act = this.activity.getBlock(bid);
      const title = sanitizeDisplayText(meta?.label || pane.liveTitle || meta?.process, "shell");

      const hdrMode = this.settings.paneHeaders || "density";
      const forceShow = this.revealHeaders || zoomedId === bid || pane.floating || Boolean(failedMsg) || foreignOwner || Boolean(act && act.state && act.state !== "idle");
      const hidden = hdrMode === "never" && !forceShow;
      const hoverMode = hdrMode === "hover" && !forceShow;

      pane.headerEl.hidden = hidden;
      pane.el.classList.toggle("needs-header", forceShow || multi);
      if (pane.mounted) this.rootEl.classList.toggle("shared-header", !multi && !forceShow && !hidden);
      pane.el.classList.toggle("hover-header", hoverMode);

      const actKey = act ? `${act.state}:${act.label || ""}` : "";
      const sig = `${hidden}|${title}|${failedMsg || ""}|${foreignOwner}|${actKey}|${zoomedId === bid}|${multi}|${pane.floating}|${this.slots.items.length}`;
      if (!hidden && pane._headerSig !== sig) {
        pane._headerSig = sig;
        setChildren(
          pane.headerEl,
          el("span", {
            class: "rr-pane-title",
            text: title,
            title: `${title} — Double-click to rename`,
            onDblclick: (ev) => {
              ev.stopPropagation();
              this._promptRenameBlock(bid, title);
            },
          }),
          zoomedId === bid ? el("button", {
            type: "button", class: "rr-btn xs", text: "Zoomed", title: "Restore other panes",
            onClick: ev => { ev.stopPropagation(); this._zoomBlock(bid); },
          }) : null,
          failedMsg ? el("span", { class: "rr-chip danger", title: failedMsg, text: "Stream disconnected" }) : null,
          !failedMsg && act && act.state && act.state !== "idle"
            ? el("span", { class: `rr-chip ${act.state === "error" ? "danger" : (act.state === "waiting" ? "warn" : "accent")}`, text: act.label || act.state })
            : null,
          el("span", { class: "rr-spacer" }),
          failedMsg ? el("button", {
            type: "button",
            class: "rr-btn xs primary",
            onClick: (ev) => { ev.stopPropagation(); this._reconnectBlock(bid); },
          }, icon("refresh", 11), "Retry") : null,
          foreignOwner ? el("button", {
            type: "button",
            class: "rr-btn xs warn",
            title: "Take ownership and fit this terminal to your browser window",
            onMousedown: ev => ev.preventDefault(),
            onClick: (ev) => { ev.stopPropagation(); this._takeBlockControl([bid]); },
          }, icon("hand", 11), "Take control") : null,
          pane.floating ? el("button", {
            type: "button",
            class: "rr-icon-btn xs",
            "aria-label": "Minimize floating pane",
            title: "Minimize floating pane",
            onClick: (ev) => { ev.stopPropagation(); this._minimizeFloatPane(bid); },
          }, icon("minimize", 12)) : null,
          pane.floating ? el("button", {
            type: "button",
            class: "rr-icon-btn xs",
            "aria-label": "Dock pane",
            title: "Dock pane back into layout",
            onClick: (ev) => { ev.stopPropagation(); this._toggleFloatPane(bid); },
          }, icon("dock", 12)) : null,
          el("button", {
            type: "button",
            class: "rr-icon-btn xs",
            "aria-label": "Split right",
            title: "Split right",
            onClick: (ev) => { ev.stopPropagation(); this._focusBlock(bid); this._splitPane("right"); },
          }, icon("splitH", 12)),
          el("button", {
            type: "button",
            class: "rr-icon-btn xs",
            "aria-label": "Split down",
            title: "Split down",
            onClick: (ev) => { ev.stopPropagation(); this._focusBlock(bid); this._splitPane("down"); },
          }, icon("splitV", 12)),
          el("button", {
            type: "button",
            class: `rr-icon-btn xs${zoomedId === bid ? " active" : ""}`,
            "aria-label": "Zoom pane",
            title: "Zoom / restore pane",
            onClick: (ev) => { ev.stopPropagation(); this._zoomBlock(bid); },
          }, icon("zoom", 12)),
          el("button", {
            type: "button",
            class: "rr-icon-btn xs",
            "aria-label": "Pane actions",
            title: "Pane menu",
            onClick: (ev) => {
              ev.stopPropagation();
              this._focusBlock(bid);
              const r = ev.currentTarget.getBoundingClientRect();
              this._openPaneContextMenu(r.left, r.bottom + 4, bid);
            },
          }, icon("dots", 12)),
          multi || this.slots.items.length > 1 ? el("button", {
            type: "button",
            class: "rr-icon-btn xs",
            "aria-label": `Close pane ${title}`,
            title: "Close pane",
            onClick: (ev) => { ev.stopPropagation(); this._requestCloseBlock(bid, title); },
          }, icon("close", 12)) : null,
        );
      }
      this._updateCopyChip(pane);
    }
  }

  _isCopyMode(pane) {
    if (!pane || !this.wasm) return false;
    return this.wasm.cursorAndModes(pane.handle).copyModeActive;
  }

  _updateCopyChip(pane) {
    if (!pane || !this.wasm) return;
    const cm = this.wasm.cursorAndModes(pane.handle);
    pane.copyChipEl.hidden = !cm.copyModeActive;
    const modeName = ["COPY", "VISUAL", "V-LINE", "V-BLOCK"][cm.copyVisualMode] || "COPY";
    const pending = cm.copyModeActive ? this.wasm.copyModePending(pane.handle) : "";
    const status = this.toolbarEl.querySelector(".rr-copy-status");
    if (status && pane.blockId === this.focusedBlockId) {
      status.hidden = !cm.copyModeActive;
      status.textContent = [modeName, pending].filter(Boolean).join(" ");
    }
    if (cm.copyModeActive) {
      setChildren(pane.copyChipEl,
        el("strong", { text: [modeName, pending].filter(Boolean).join(" ") }),
        el("span", { text: "hjkl · w/b/e · v/V/Ctrl+V · / ? · y yank · Esc exit" }),
      );
    }
  }

  fitAllVisiblePanes(forceSendResize = false) {
    if (!this.wasm || this.slotClosed) return;
    if (this.slots.selected !== this && this.slots.selected?.keyboardOpen) return;
    for (const pane of this.panes.values()) {
      if (!pane.mounted || !pane.renderer) continue;
      // Preserve exact remote snapshot geometry while hydration bytes are replaying!
      if (pane.hydrating) continue;
      if (pane.floating) {
        const g = this.localFloating.get(pane.blockId);
        if (g) {
          const w = this.stageEl.clientWidth, h = this.stageEl.clientHeight;
          Object.assign(pane.el.style, {
            width: Math.min(w, g.width) + "px", height: Math.min(h, g.height) + "px",
            left: Math.max(0, Math.min(g.x, w - g.width)) + "px",
            top: Math.max(0, Math.min(g.y, h - g.height)) + "px",
          });
        }
      }
      const rect = pane.canvasWrap.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 20) continue;
      const canResize = this._canResizeBlock(pane.blockId);
      if (!canResize) {
        // Foreign-owned panes must NEVER send resize RPCs; keep the owner's remote grid geometry
        // and enable GPU-accelerated scrollable viewport panning whenever the remote grid exceeds
        // the local browser window so bottom chat bars / prompts are never clipped.
        const cols = pane.remoteCols >= 2 ? pane.remoteCols : pane.cols;
        const rows = pane.remoteRows >= 1 ? pane.remoteRows : pane.rows;
        if (pane.cols !== cols || pane.rows !== rows) {
          pane.cols = cols;
          pane.rows = rows;
          this.wasm.resize(pane.handle, cols, rows);
        }
        this._syncForeignPaneViewport(pane);
        continue;
      }
      this._resetPanePan(pane);
      let fit;
      try {
        fit = pane.renderer.fitToContainer(rect.width, rect.height);
      } catch {
        // DPR-triggered WebGL2 atlas rebuild failure -> deliberately fall back to Canvas2D (S4-R5-P2-01)!
        this._fallbackPaneToCanvas2D(pane);
        continue;
      }
      const { cols, rows } = fit;
      const changed = cols !== pane.cols || rows !== pane.rows;
      const remoteDiffers =
        (pane.remoteCols >= 2 && cols !== pane.remoteCols) ||
        (pane.remoteRows >= 1 && rows !== pane.remoteRows);
      if (changed) {
        pane.cols = cols;
        pane.rows = rows;
        this.wasm.resize(pane.handle, cols, rows);
      }
      const resizeSig = `${cols}x${rows}`;
      const needSend = forceSendResize || changed || (remoteDiffers && pane._pendingResizeSig !== resizeSig);
      if (needSend && this.activeSessionId && this.connState === "connected") {
        const geomGen = pane._geomGen || 0;
        pane._pendingResizeSig = resizeSig;
        this._rpc(rexRpc.blockResize(this.activeSessionId, pane.blockId, cols, rows))
          .then(() => {
            if (
              this._canResizeBlock(pane.blockId) &&
              !pane.hydrating &&
              pane._geomGen === geomGen &&
              pane._pendingResizeSig === resizeSig
            ) {
              pane.remoteCols = cols;
              pane.remoteRows = rows;
              pane._pendingResizeSig = "";
            }
          })
          .catch(() => {
            if (pane._pendingResizeSig === resizeSig) pane._pendingResizeSig = "";
          });
      }
      pane.dirty = true;
    }
  }

  _focusBlock(blockId) {
    if (!blockId) return;
    const prevId = this.focusedBlockId;
    const changed = prevId !== blockId;
    this.focusedBlockId = blockId;

    // Toggle focused class & repaint cursor cleanly WITHOUT rebuilding header buttons on mousedown!
    if (changed) {
      const prevPane = prevId ? this.panes.get(prevId) : null;
      if (prevPane) {
        prevPane.el.classList.remove("focused");
        prevPane.renderer?.invalidate?.();
        prevPane.dirty = true;
      }
      const nextPane = this.panes.get(blockId);
      if (nextPane) {
        nextPane.el.classList.add("focused");
        this._updateCopyChip(nextPane);
        nextPane.renderer?.invalidate?.();
        nextPane.dirty = true;
      }
      if (this.activeSessionId && this.connState === "connected") {
        this._rpc(rexRpc.focusBlock(this.activeSessionId, blockId)).catch(() => {});
      }
    }
    if (!this.modals.isOpen() && !this.palette.isOpen() && !this.ctxMenu.isOpen() && !this.inlineRenameWindowId) {
      if (this.keyBar.coarse && !this.settings.openKeyboardManually) this._showKeyboard();
      else this._restoreTerminalFocus();
    }
  }

  async _selectSession(sessionId) {
    if (!sessionId) return;
    this.activeSessionId = sessionId;
    const view = this.views.get(sessionId) || await this._refreshSessionView(sessionId);
    const activeWin = getActiveWindow(view);
    this.activeWindowId = getWindowId(activeWin) || null;
    if (typeof window !== "undefined" && window.innerWidth <= 720 && this.settings.sidebarOpen) {
      this.settings.sidebarOpen = false;
      this.slots.settings.sidebarOpen = false;
      saveStoredSettings(this.slots.settings);
    }
    this._pushHistory(this.activeSessionId, this.activeWindowId);
    this._renderAll({ focusTerminal: true });
    this._syncSubscriptions();
  }

  async _focusWindow(sessionId, windowId) {
    if (!sessionId || !windowId) return;
    // Short-circuit click on already-active tab so human-paced double-click (120ms) isn't broken by toolbar DOM replacement (F-2-7)!
    if (sessionId === this.activeSessionId && windowId === this.activeWindowId) {
      if (typeof window !== "undefined" && window.innerWidth <= 720 && this.settings.sidebarOpen) {
        this._updateSettings({ sidebarOpen: false }, { preserveToolbarFocus: false });
      }
      this._restoreTerminalFocus();
      return;
    }
    this.activeSessionId = sessionId;
    this.activeWindowId = windowId;
    if (typeof window !== "undefined" && window.innerWidth <= 720 && this.settings.sidebarOpen) {
      this.settings.sidebarOpen = false;
      this.slots.settings.sidebarOpen = false;
      saveStoredSettings(this.slots.settings);
    }
    this._pushHistory(sessionId, windowId);
    await this._rpc(rexRpc.focusWindow(sessionId, windowId)).catch(() => {});
    const view = this.views.get(sessionId);
    if (view) view.active_window_id = windowId;
    this._renderAll({ focusTerminal: true });
    this._syncSubscriptions();
  }

  _pushHistory(sessionId, windowId) {
    if (!sessionId || !windowId) return;
    const cur = this.navHistory[this.navIndex];
    if (cur && cur.sessionId === sessionId && cur.windowId === windowId) return;
    this.navHistory = this.navHistory.slice(0, this.navIndex + 1);
    this.navHistory.push({ sessionId, windowId });
    if (this.navHistory.length > 64) this.navHistory.shift();
    this.navIndex = this.navHistory.length - 1;
  }

  _navigateHistory(delta) {
    const nextIdx = this.navIndex + delta;
    if (nextIdx < 0 || nextIdx >= this.navHistory.length) return;
    this.navIndex = nextIdx;
    const entry = this.navHistory[nextIdx];
    this.activeSessionId = entry.sessionId;
    this.activeWindowId = entry.windowId;
    this._renderAll();
    this._syncSubscriptions();
  }

  // ---- Context Menus (Tab / Session / Pane) ----

  _openTabContextMenu(x, y, sessionId, win, idx, wins) {
    const wid = getWindowId(win);
    const tabName = this._tabLabel(win, idx);
    const otherSessions = this.sessions.filter((s) => getSessionId(s) !== sessionId);
    const muted = this.activity.isMuted(wid);

    const items = [
      { id: "tab.rename", label: "Rename Tab…", icon: "edit", shortcut: "ctrl+shift+f2", action: () => {
        if (sessionId === this.activeSessionId) {
          this._startInlineTabRename(wid);
        } else {
          this._promptRenameWindow(sessionId, wid, tabName);
        }
      } },
      { id: "tab.pin", label: this.pinned.has(wid) ? "Unpin tab" : "Pin tab", action: () => {
        if (this.pinned.has(wid)) this.pinned.delete(wid);
        else this.pinned.set(wid, sessionId);
        this._renderToolbar();
        this._restoreTerminalFocus();
      } },
      { id: "tab.new", label: "New Tab", icon: "plus", shortcut: "ctrl+alt+t", action: () => this._newWindow(sessionId) },
      { divider: true },
      { id: "tab.move_left", label: "Move Tab Left", icon: "chevronLeft", shortcut: "ctrl+shift+pageup", disabled: idx <= 0, action: () => this._moveWindow(sessionId, wid, idx - 1) },
      { id: "tab.move_right", label: "Move Tab Right", icon: "chevronRight", shortcut: "ctrl+shift+pagedown", disabled: idx >= wins.length - 1, action: () => this._moveWindow(sessionId, wid, idx + 1) },
      ...(otherSessions.length ? [
        { divider: true },
        { heading: "Transfer to Session" },
        ...otherSessions.slice(0, 8).map((os, osi) => {
          const osid = getSessionId(os);
          return {
            id: `tab.transfer.${osid}`,
            label: resolveSessionLabel(os, osi),
            icon: "server",
            action: () => this._transferWindow(sessionId, wid, osid),
          };
        }),
      ] : []),
      { divider: true },
      { id: "tab.mute", label: muted ? "Unmute Notifications" : "Mute Notifications", icon: muted ? "bell" : "bellOff", action: () => this.activity.toggleMute(wid) },
      { id: "tab.close_others", label: "Close Other Tabs", icon: "close", disabled: wins.length <= 1, action: () => this._requestCloseOtherWindows(sessionId, wid, tabName) },
      { id: "tab.close", label: "Close Tab", icon: "close", danger: true, action: () => this._requestCloseWindow(sessionId, wid, tabName) },
    ];
    this.ctxMenu.open({ x, y, items, ariaLabel: `Tab menu for ${tabName}`, onClose: () => this._restoreTerminalFocus() });
  }

  _openSessionContextMenu(x, y, sess, idx) {
    const sid = getSessionId(sess);
    const sLabel = resolveSessionLabel(sess, idx);
    this.ctxMenu.open({
      x, y,
      ariaLabel: `Session menu for ${sLabel}`,
      onClose: () => this._restoreTerminalFocus(),
      items: [
        { id: "sess.rename", label: "Rename Session…", icon: "edit", action: () => this._promptRenameSession(sid, sLabel) },
        { id: "sess.new_tab", label: "New Tab in Session", icon: "plus", action: () => this._newWindow(sid) },
        { divider: true },
        { id: "sess.up", label: "Move Session Up", icon: "chevronUp", disabled: idx <= 0, action: () => this._moveSession(sid, idx - 1) },
        { id: "sess.down", label: "Move Session Down", icon: "chevronDown", disabled: idx >= this.sessions.length - 1, action: () => this._moveSession(sid, idx + 1) },
        { divider: true },
        { id: "sess.destroy", label: "Destroy Session…", icon: "close", danger: true, action: () => this._requestDestroySession(sid, sLabel) },
      ],
    });
  }

  _openPaneContextMenu(x, y, blockId) {
    const win = this._activeWindow();
    const blocks = collectWindowBlocks(win);
    const meta = blocks.find((b) => b.block_id === blockId);
    const pane = this.panes.get(blockId);
    const title = sanitizeDisplayText(meta?.label || pane?.liveTitle || meta?.process, "shell");
    const multi = blocks.length > 1;
    const zoomed = getZoomedBlockId(win) === blockId;
    const isFloating = Boolean(pane?.floating);

    this.ctxMenu.open({
      x, y,
      ariaLabel: `Pane menu for ${title}`,
      onClose: () => this._restoreTerminalFocus(),
      items: [
        { id: "pane.split_r", label: "Split Right", icon: "splitH", shortcut: "ctrl+shift+d", action: () => this._splitPane("right") },
        { id: "pane.split_d", label: "Split Down", icon: "splitV", shortcut: "ctrl+alt+d", action: () => this._splitPane("down") },
        { id: "pane.split_l", label: "Split Left", icon: "splitH", action: () => this._splitPane("left") },
        { id: "pane.split_u", label: "Split Up", icon: "splitV", action: () => this._splitPane("up") },
        { id: "pane.new_float", label: "New Floating Pane", icon: "float", action: () => this._newFloatingPane() },
        { divider: true },
        { id: "pane.rename", label: "Rename Pane…", icon: "edit", action: () => this._promptRenameBlock(blockId, title) },
        { id: "pane.float_toggle", label: isFloating ? "Dock Pane" : "Float Pane", icon: isFloating ? "dock" : "float", action: () => this._toggleFloatPane(blockId) },
        ...(isFloating ? [{ id: "pane.minimize", label: "Minimize Floating Pane", icon: "minimize", action: () => this._minimizeFloatPane(blockId) }] : []),
        { id: "pane.zoom", label: zoomed ? "Restore Pane Size" : "Zoom Pane", icon: "zoom", shortcut: "ctrl+shift+enter", action: () => this._zoomBlock(blockId) },
        { id: "pane.swap", label: "Swap Panes", icon: "refresh", disabled: !multi, action: () => this._swapBlocks() },
        { id: "pane.detach", label: "Detach Pane", icon: "plus", disabled: !multi, action: () => this._detachBlock(blockId) },
        { id: "pane.take", label: "Take Control", icon: "hand", action: () => this._takeBlockControl([blockId]) },
        { divider: true },
        { id: "pane.copy", label: "Copy Selection", icon: "copy", shortcut: "ctrl+shift+c", action: () => this._copySelection(blockId) },
        { id: "pane.paste", label: "Paste", icon: "copy", shortcut: "ctrl+shift+v", action: () => this._pasteFromClipboard(blockId) },
        { id: "pane.find", label: "Find in Scrollback…", icon: "search", shortcut: "ctrl+shift+f", action: () => this._openFindBar(blockId) },
        { id: "pane.copy_mode", label: "Vim Copy Mode", icon: "terminal", shortcut: "ctrl+shift+x", action: () => this._enterCopyMode(blockId) },
        { divider: true },
        { id: "pane.ports", label: "Listening Ports…", icon: "ports", action: () => this._openPortsModal(blockId, title) },
        ...(this.capabilities.programResume !== false
          ? [{ id: "pane.resume", label: "Program Resume History…", icon: "undo", action: () => this._openResumeModal(blockId, title) }]
          : []),
        { id: "pane.insert_path", label: "Insert Remote Path…", icon: "folder", action: () => this._openDirModal(blockId, "insert") },
        { id: "pane.cd_dir", label: "Go to Directory…", icon: "folder", action: () => this._openDirModal(blockId, "cd") },
        { divider: true },
        { id: "pane.clear", label: "Clear Scrollback", icon: "refresh", action: () => { if (pane && this.wasm) { this.wasm.clearScrollback(pane.handle); pane.dirty = true; } } },
        { id: "pane.reset", label: "Reset Terminal", icon: "refresh", action: () => this._resetBlock(blockId) },
        { id: "pane.reconnect", label: "Reconnect Stream", icon: "refresh", shortcut: "ctrl+shift+r", action: () => this._reconnectBlock(blockId) },
        { id: "pane.close", label: "Close Pane", icon: "close", danger: true, action: () => this._requestCloseBlock(blockId, title) },
      ],
    });
  }

  // ---- Rex RPC Actions (100% Rev-31 Schema Conformant) ----

  _promptNewSession() {
    this.modals.openTextPrompt({
      title: "New Rex Session",
      label: "Session name",
      placeholder: "e.g. dev-workspace",
      confirmLabel: "Create",
      onSubmit: async (label) => {
        try {
          const res = await this._rpc(rexRpc.createSession(label));
          await this._bootstrapSessions();
          if (res?.session_id) await this._selectSession(res.session_id);
        } catch (err) {
          this._toast(`Create session failed: ${err.message}`, "crit");
        }
      },
      onClose: () => this._restoreTerminalFocus(),
    });
  }

  async _newWindow(sessionId) {
    if (!sessionId) return;
    try {
      const res = await this._rpc(rexRpc.newWindow(sessionId));
      await this._refreshSessionView(sessionId);
      if (res?.window_id) this.activeWindowId = res.window_id;
      this.activeSessionId = sessionId;
      this._renderAll({ focusTerminal: true });
      this._syncSubscriptions();
    } catch (err) {
      this._toast(`New tab failed: ${err.message}`, "crit");
    }
  }

  async _renameWindow(sessionId, windowId, label) {
    try {
      await this._rpc(rexRpc.setWindowLabel(sessionId, windowId, label));
      await this._refreshSessionView(sessionId);
      this._renderAll();
    } catch (err) {
      this._toast(`Rename tab failed: ${err.message}`, "crit");
    }
  }

  _promptRenameWindow(sessionId, windowId, current) {
    this.modals.openTextPrompt({
      title: "Rename Tab",
      label: "Tab name",
      value: current,
      onSubmit: (next) => { if (next) this._renameWindow(sessionId, windowId, next); },
      onClose: () => this._restoreTerminalFocus(),
    });
  }

  _promptRenameSession(sessionId, current) {
    this.modals.openTextPrompt({
      title: "Rename Session",
      label: "Session name",
      value: current,
      onSubmit: async (next) => {
        if (!next) return;
        try {
          await this._rpc(rexRpc.setSessionLabel(sessionId, next));
          const s = this.sessions.find((x) => getSessionId(x) === sessionId);
          if (s) s.label = next;
          await this._refreshSessionView(sessionId);
          this._renderAll();
        } catch (err) {
          this._toast(`Rename session failed: ${err.message}`, "crit");
        }
      },
      onClose: () => this._restoreTerminalFocus(),
    });
  }

  _promptRenameBlock(blockId, current) {
    this.modals.openTextPrompt({
      title: "Rename Pane",
      label: "Pane label",
      value: current,
      onSubmit: async (next) => {
        if (!next || !this.activeSessionId) return;
        try {
          await this._rpc(rexRpc.setBlockLabel(this.activeSessionId, blockId, next));
          await this._refreshSessionView(this.activeSessionId);
          this._renderAll();
        } catch (err) {
          this._toast(`Rename pane failed: ${err.message}`, "crit");
        }
      },
      onClose: () => this._restoreTerminalFocus(),
    });
  }

  async _moveWindow(sessionId, windowId, targetIdx) {
    try {
      const wins = getSessionWindows(this.views.get(sessionId));
      const curIdx = wins.findIndex((w) => getWindowId(w) === windowId);
      if (curIdx < 0 || targetIdx < 0 || targetIdx >= wins.length || curIdx === targetIdx) return;
      // Rex `session.move_window` places window just before `before_window_id` (omit for end).
      const beforeWin = targetIdx < curIdx ? wins[targetIdx] : wins[targetIdx + 1];
      const beforeId = beforeWin ? getWindowId(beforeWin) : null;
      await this._rpc(rexRpc.moveWindow(sessionId, windowId, beforeId));
      await this._refreshSessionView(sessionId);
      this._renderChrome();
    } catch (err) {
      this._toast(`Move tab failed: ${err.message}`, "warn");
    }
  }

  async _transferWindow(sessionId, windowId, targetSessionId) {
    try {
      await this._rpc(rexRpc.transferWindow(sessionId, windowId, targetSessionId));
      await Promise.all([this._refreshSessionView(sessionId), this._refreshSessionView(targetSessionId)]);
      if (this.pinned.has(windowId)) this.pinned.set(windowId, targetSessionId);
      this.activeSessionId = targetSessionId;
      this.activeWindowId = windowId;
      this._renderAll();
      this._syncSubscriptions();
    } catch (err) {
      this._toast(`Transfer tab failed: ${err.message}`, "warn");
    }
  }

  async _moveSession(sessionId, targetIdx) {
    const gen = this.connGen;
    try {
      const curIdx = this.sessions.findIndex((s) => getSessionId(s) === sessionId);
      if (curIdx < 0 || targetIdx < 0 || targetIdx >= this.sessions.length || curIdx === targetIdx) return;
      const beforeSess = targetIdx < curIdx ? this.sessions[targetIdx] : this.sessions[targetIdx + 1];
      const beforeId = beforeSess ? getSessionId(beforeSess) : null;
      await this._rpc(rexRpc.moveSession(sessionId, beforeId));
      if (gen !== this.connGen || this.slotClosed) return;
      const reqSeq = ++this.sessionListSeq;
      const res = await this._rpc(rexRpc.listSessions());
      await this._applyAcceptedSessionList(res, reqSeq, gen);
    } catch (err) {
      if (gen === this.connGen) {
        this._toast(`Move session failed: ${err.message}`, "warn");
      }
    }
  }

  _requestCloseWindow(sessionId, windowId, label) {
    const doClose = async () => {
      try {
        await this._rpc(rexRpc.closeWindow(sessionId, windowId));
        this.undoAvailable = true;
        await this._refreshSessionView(sessionId);
        const wins = getSessionWindows(this.views.get(sessionId));
        if (this.activeWindowId === windowId) this.activeWindowId = getWindowId(wins[0]) || null;
        this._pruneOrphanPanes();
        this._renderAll();
        this._syncSubscriptions();
        this._toast(`Closed tab "${label}" (Ctrl+Shift+U to undo)`, "info");
      } catch (err) {
        this._toast(`Close tab failed: ${err.message}`, "crit");
      }
    };
    if (!this.settings.confirmClose) { doClose(); return; }
    this.modals.openConfirm({
      title: `Close tab "${label}"?`,
      message: "Programs running inside this tab will be terminated on the Rex server.",
      cancelLabel: "Keep running",
      confirmLabel: "Close tab",
      onConfirm: doClose,
      onClose: () => this._restoreTerminalFocus(),
    });
  }

  _requestCloseOtherWindows(sessionId, keepWindowId, keepLabel) {
    const others = getSessionWindows(this.views.get(sessionId)).filter((w) => getWindowId(w) !== keepWindowId);
    if (!others.length) return;
    const doClose = async () => {
      for (const w of others) {
        await this._rpc(rexRpc.closeWindow(sessionId, getWindowId(w))).catch(() => {});
      }
      this.undoAvailable = true;
      await this._refreshSessionView(sessionId);
      this.activeWindowId = keepWindowId;
      this._pruneOrphanPanes();
      this._renderAll();
      this._syncSubscriptions();
      this._toast(`Closed ${others.length} other ${others.length === 1 ? "tab" : "tabs"}`, "info");
    };
    if (!this.settings.confirmClose) { doClose(); return; }
    this.modals.openConfirm({
      title: `Close ${others.length} other ${others.length === 1 ? "tab" : "tabs"}?`,
      message: `All tabs in this session except "${keepLabel}" will be closed and their processes terminated.`,
      cancelLabel: "Keep running",
      confirmLabel: "Close other tabs",
      onConfirm: doClose,
      onClose: () => this._restoreTerminalFocus(),
    });
  }

  _requestDestroySession(sessionId, label) {
    this.modals.openConfirm({
      title: `Destroy session "${label}"?`,
      message: "This terminates every tab and running program inside this Rex session.",
      cancelLabel: "Keep running",
      confirmLabel: "Destroy session",
      onConfirm: async () => {
        try {
          await this._rpc(rexRpc.destroySession(sessionId));
          this.undoAvailable = true;
          await this._bootstrapSessions();
        } catch (err) {
          this._toast(`Destroy session failed: ${err.message}`, "crit");
        }
      },
      onClose: () => this._restoreTerminalFocus(),
    });
  }

  async _splitPane(direction) {
    if (!this.activeSessionId || !this.focusedBlockId) return;
    try {
      const res = await this._rpc(rexRpc.newSplit(this.activeSessionId, this.focusedBlockId, direction));
      await this._refreshSessionView(this.activeSessionId);
      const newBid = res?.block_ids?.[0] || res?.block_id || null;
      if (newBid) this.focusedBlockId = newBid;
      this._renderAll({ focusTerminal: true });
      this._syncSubscriptions();
    } catch (err) {
      this._toast(`Split failed: ${err.message}`, "crit");
    }
  }

  async _zoomBlock(blockId) {
    if (!this.activeSessionId || !blockId) return;
    try {
      const win = this._activeWindow();
      const currentlyZoomed = getZoomedBlockId(win) === blockId;
      await this._rpc(rexRpc.zoomBlock(this.activeSessionId, blockId, !currentlyZoomed));
      await this._refreshSessionView(this.activeSessionId);
      this._renderAll({ focusTerminal: true });
    } catch (err) {
      this._toast(`Zoom failed: ${err.message}`, "warn");
    }
  }

  async _swapBlocks() {
    if (!this.activeSessionId || !this.focusedBlockId) return;
    const win = this._activeWindow();
    const blocks = collectWindowBlocks(win);
    const other = blocks.find((b) => b.block_id !== this.focusedBlockId);
    if (!other) return;
    try {
      await this._rpc(rexRpc.swapBlocks(this.activeSessionId, this.focusedBlockId, other.block_id));
      await this._refreshSessionView(this.activeSessionId);
      this._renderAll({ focusTerminal: true });
    } catch (err) {
      this._toast(`Swap panes failed: ${err.message}`, "warn");
    }
  }

  async _detachBlock(blockId) {
    if (!this.activeSessionId || !blockId) return;
    try {
      await this._rpc(rexRpc.detachBlock(this.activeSessionId, blockId));
      this.localFloating.delete(blockId);
      await this._refreshSessionView(this.activeSessionId);
      this._pruneOrphanPanes();
      this._renderAll({ focusTerminal: true });
      this._syncSubscriptions();
    } catch (err) {
      this._toast(`Detach pane failed: ${err.message}`, "warn");
    }
  }

  async _takeBlockControl(blockIds) {
    if (!this.activeSessionId || !blockIds.length) return;
    const session = this.activeSessionId, gen = this.connGen;
    const current = () => this.active && !this.slotClosed && this.activeSessionId === session && gen === this.connGen;
    const id = blockIds.includes(this.focusedBlockId) ? this.focusedBlockId : blockIds[0];
    this._focusBlock(id);
    try {
      await this._rpc(rexRpc.attach(session)).catch(() => {});
      if (!current()) return;
      await this._rpc(rexRpc.ownBlock(session, blockIds, "take"));
      if (!current()) return;
      await this._refreshSessionView(session);
      if (!current()) return;
      this._syncVisualViewport();
      this.fitAllVisiblePanes(true);
      this._revealAfterFit = id;
      this._scheduleFit();
      this._updatePaneHeaders();
      this._toast("Took pane control", "info");
    } catch (err) {
      this._toast(`Take control failed: ${err.message}`, "warn");
    }
  }

  _requestCloseBlock(blockId, label) {
    const doClose = async () => {
      try {
        await this._rpc(rexRpc.closeBlock(this.activeSessionId, blockId));
        this.undoAvailable = true;
        this.localFloating.delete(blockId);
        this._disposePane(blockId);
        await this._refreshSessionView(this.activeSessionId);
        this._pruneOrphanPanes();
        this._renderAll();
        this._syncSubscriptions();
      } catch (err) {
        this._toast(`Close pane failed: ${err.message}`, "crit");
      }
    };
    if (!this.settings.confirmClose) { doClose(); return; }
    this.modals.openConfirm({
      title: `Close pane "${label}"?`,
      message: "Closing this pane terminates the process running inside it.",
      cancelLabel: "Keep running",
      confirmLabel: "Close pane",
      onConfirm: doClose,
      onClose: () => this._restoreTerminalFocus(),
    });
  }

  async _undoClose() {
    try {
      const res = await this._rpc(rexRpc.undoClose());
      if (res?.restored === false) {
        this._toast("Nothing left to undo", "info");
        this.undoAvailable = false;
        this._renderChrome();
        return;
      }
      await this._bootstrapSessions();
      if (res?.session_id) this.activeSessionId = res.session_id;
      if (res?.window_id) this.activeWindowId = res.window_id;
      this._renderAll({ focusTerminal: true });
      this._syncSubscriptions();
      this._toast("Restored closed item", "info");
    } catch (err) {
      this._toast(`Undo close unavailable: ${err.message}`, "warn");
    }
  }

  async _resetBlock(blockId) {
    const pane = this.panes.get(blockId);
    if (pane && this.wasm) {
      this.wasm.reset(pane.handle);
      pane.dirty = true;
    }
    if (this.activeSessionId) {
      await this._rpc(rexRpc.blockMethod(this.activeSessionId, blockId, "reset", {})).catch(() => {});
    }
  }

  _reconnectBlock(blockId) {
    this._markOperatorActivity();
    this._expirePasteModal(blockId);
    this.reauthBufferable.delete(blockId);
    this.reauthPoisoned.delete(blockId);
    this.reauthInputQueue.delete(blockId);
    const pane = this.panes.get(blockId);
    if (pane) {
      pane.hydrating = true;
      pane.hydrated = false;
      pane._warnedNotReady = false;
    }
    this.failedBlocks.delete(blockId);
    const nextGen = (this.subGens.get(blockId) || 1) + 1;
    this.subGens.set(blockId, nextGen);
    if (this.activeSessionId && this.transport?.resync) {
      this.transport.resync(this.activeSessionId, blockId, nextGen);
    } else {
      this._syncSubscriptions();
    }
    this._updatePaneHeaders();
  }

  _modalGuard(blockId) {
    const gen = this.connGen, session = this.activeSessionId, epoch = this.slots.selectionEpoch;
    return () => !this.slotClosed && this.active && this.connGen === gen && this.activeSessionId === session &&
      this.slots.selected === this && this.slots.selectionEpoch === epoch && this._isBlockVisible(blockId);
  }

  async _openPortsModal(blockId, label) {
    const current = this._modalGuard(blockId);
    try {
      const res = await this._rpc(rexRpc.blockMethod(this.activeSessionId, blockId, "ports", {}));
      if (!current()) return;
      this.modals.openPorts({
        blockLabel: label,
        ports: res?.ports || (Array.isArray(res) ? res : []),
        processes: Array.isArray(res?.processes) ? res.processes : [],
        status: typeof res?.status === "string" ? res.status : "ok",
        truncated: Boolean(res?.truncated),
        onClose: () => this._restoreTerminalFocus(),
      });
    } catch (err) {
      this._toast(`Listening ports unavailable: ${err.message}`, "warn");
    }
  }

  async _openResumeModal(blockId, label) {
    const current = this._modalGuard(blockId);
    try {
      const res = await this._rpc(rexRpc.blockMethod(this.activeSessionId, blockId, "program_resume_records", {}));
      if (!current()) return;
      this.modals.openResumeRecords({
        blockLabel: label,
        records: res?.records || (Array.isArray(res) ? res : []),
        onRunCommand: (cmd) => {
          if (!current()) return;
          if (containsControlChars(cmd)) {
            this._toast("Refused to type command containing control characters", "warn");
            return;
          }
          this._sendPtyInput(blockId, cmd);
        },
        onClose: () => this._restoreTerminalFocus(),
      });
    } catch (err) {
      this._toast(`Program resume unavailable: ${err.message}`, "warn");
    }
  }

  async _openDirModal(blockId, mode) {
    const current = this._modalGuard(blockId);
    let initialPath = "/";
    try {
      const pwdRes = await this._rpc(rexRpc.blockMethod(this.activeSessionId, blockId, "pwd", {}));
      const decoded = decodeRexPwdUrl(pwdRes?.pwd);
      if (decoded && !containsControlChars(decoded)) initialPath = decoded;
    } catch {}
    if (!current()) return;
    this.modals.openDirectoryPicker({
      initialPath,
      mode,
      listDirFn: async dir => {
        if (!current()) throw new Error("The original terminal is no longer active");
        return this._rpc(rexRpc.blockMethod(this.activeSessionId, blockId, "list_dir", { path: dir, files: true, limit: 200 }));
      },
      onPick: (picked) => {
        if (!current()) return;
        const raw = String(picked || "");
        if (containsControlChars(raw)) {
          this._toast("Refused path containing control characters", "warn");
          return;
        }
        const quoted = shellQuoteArg(raw);
        // Never append `\r` automatically (matches native Rex Rune: avoids executing pre-existing shell input!).
        if (mode === "cd") this._sendPtyInput(blockId, `cd ${quoted}`);
        else this._sendPtyInput(blockId, quoted);
      },
      onClose: () => this._restoreTerminalFocus(),
    });
  }

  _enterCopyMode(blockId = this.focusedBlockId) {
    const pane = blockId ? this.panes.get(blockId) : null;
    if (!pane || !this.wasm) return;
    // Entering Copy Mode during a 4401 refresh discards any queued buffer immediately so a
    // subsequent WASM reset during reconnect cannot replay pre-Copy-Mode input!
    if (this._isReauthBuffering(blockId)) {
      this._poisonReauthBuffer(blockId);
    }
    this._resetInput();
    this.wasm.enterCopyMode(pane.handle);
    this._updateCopyChip(pane);
    if (pane.panOverflowY || pane.panOverflowX) {
      this._followForeignPaneCursor(pane, { revealCursor: true });
    }
    pane.dirty = true;
    this._restoreTerminalFocus();
  }

  _copySelection(blockId = this.focusedBlockId) {
    const pane = blockId ? this.panes.get(blockId) : null;
    if (!pane || !this.wasm) return false;
    const text = this.wasm.selectedText(pane.handle);
    if (!text) return false;
    this._writeClipboard(text);
    this._toast(`Copied ${text.length} chars`, "info");
    return true;
  }

  _canDispatchPaste({ blockId, expectedGen, expectedSession, expectedWindow, expectedPane, selectionEpoch }) {
    if (
      this.slotClosed ||
      !this.active ||
      this.slots.selected !== this ||
      this.slots.selectionEpoch !== selectionEpoch ||
      this.connState !== "connected" ||
      this.connGen !== expectedGen ||
      this.activeSessionId !== expectedSession ||
      this.activeWindowId !== expectedWindow ||
      this.focusedBlockId !== blockId
    ) {
      return false;
    }
    const curPane = this.panes.get(blockId);
    if (!curPane || (expectedPane && curPane !== expectedPane) || !this._isPaneReadyForInput(curPane)) {
      return false;
    }
    return this._isBlockVisible(blockId);
  }

  async _pasteFromClipboard(blockId = this.focusedBlockId) {
    if (!blockId) return;
    const pane = this.panes.get(blockId);
    const guard = {
      blockId,
      expectedGen: this.connGen,
      selectionEpoch: this.slots.selectionEpoch,
      expectedSession: this.activeSessionId,
      expectedWindow: this.activeWindowId,
      expectedPane: pane,
    };
    if (!this._canDispatchPaste(guard)) {
      if (this._isReauthBuffering(blockId)) this._poisonReauthBuffer(blockId);
      return;
    }
    this.pendingClipboardReads.set(blockId, (this.pendingClipboardReads.get(blockId) || 0) + 1);
    try {
      const text = await navigator.clipboard.readText();
      // Revalidate active workspace, window, focus, pane identity & visibility after async clipboard read (R4-P1-02)!
      if (!this._canDispatchPaste(guard)) {
        if (this._isReauthBuffering(blockId)) this._poisonReauthBuffer(blockId);
        return;
      }
      if (text && this._inputContext()) this._pasteIntoBlock(blockId, text, guard);
    } catch {
      if (this._isReauthBuffering(blockId)) this._poisonReauthBuffer(blockId);
      if (!this._canDispatchPaste(guard) || !this._inputContext()) return;
      this._activePasteModalBlockId = blockId;
      this.modals.openManualPaste({
        onSubmit: value => this._pasteIntoBlock(blockId, value, guard),
        onClose: () => {
          this._activePasteModalBlockId = null;
          this._restoreTerminalFocus();
        },
      });
    } finally {
      const rem = (this.pendingClipboardReads.get(blockId) || 1) - 1;
      if (rem <= 0) this.pendingClipboardReads.delete(blockId);
      else this.pendingClipboardReads.set(blockId, rem);
    }
  }

  _pasteIntoBlock(
    blockId,
    rawText,
    {
      expectedGen = this.connGen,
      selectionEpoch = this.slots.selectionEpoch,
      expectedSession = this.activeSessionId,
      expectedWindow = this.activeWindowId,
      expectedPane = this.panes.get(blockId),
    } = {},
  ) {
    const guard = { blockId, expectedGen, expectedSession, expectedWindow, expectedPane, selectionEpoch };
    if (!this._canDispatchPaste(guard)) {
      if (this._isReauthBuffering(blockId)) this._poisonReauthBuffer(blockId);
      return;
    }
    const { text, stripped } = sanitizePasteText(rawText);
    if (!text) {
      if (stripped) this._toast("Blocked paste containing only unsafe control characters", "warn");
      return;
    }
    const send = () => {
      // Revalidate ALL target & visibility invariants right before dispatch (including after confirm modal!).
      if (!this._canDispatchPaste(guard)) return;
      this._markOperatorActivity();
      const curPane = this.panes.get(blockId);
      const bracketed = this.wasm && ((this.wasm.cursorAndModes(curPane.handle).modes & MODE_BRACKETED_PASTE) !== 0);
      if (expectedSession) {
        this._rpc(rexRpc.blockPaste(expectedSession, blockId, text)).catch((err) => {
          // If an in-flight paste failed across a 4401 refresh, poison the pane's refresh buffer so
          // a subsequent Enter cannot execute a half-typed command!
          if (this._isReauthBuffering(blockId)) {
            this._poisonReauthBuffer(blockId);
          }
          // Only fall back to raw PTY bytes when gateway explicitly rejects block.event paste!
          // NEVER fall back on timeout/unconfirmed errors to prevent double-pasting!
          if (!err?.unconfirmed && (err?.code === "method_not_allowed" || err?.code === "unsupported")) {
            if (this._canDispatchPaste(guard)) {
              // Re-read current DEC ?2004 bracketed paste mode live immediately before fallback dispatch (S4-R5-P2-04)!
              const livePane = this.panes.get(blockId);
              const liveBracketed = Boolean(
                livePane && this.wasm && ((this.wasm.cursorAndModes(livePane.handle).modes & MODE_BRACKETED_PASTE) !== 0),
              );
              this._sendPtyInput(blockId, liveBracketed ? `\x1b[200~${text}\x1b[201~` : text);
            }
          } else {
            this._toast(`Paste failed: ${err?.message || "unconfirmed"}`, "warn");
          }
        });
      } else {
        this._sendPtyInput(blockId, bracketed ? `\x1b[200~${text}\x1b[201~` : text);
      }
    };
    if (stripped || (this.settings.confirmPaste && needsPasteConfirm(text, stripped))) {
      const lines = text.split(/\r?\n/).length;
      const warnNote = stripped ? " Unsafe escape/control characters were removed." : "";
      this._activePasteModalBlockId = blockId;
      this.modals.openConfirm({
        title: stripped ? "Confirm Sanitized Paste" : "Confirm Multiline Paste",
        message: `Paste ${text.length} characters across ${lines} lines into the active terminal?${warnNote}`,
        cancelLabel: "Cancel",
        confirmLabel: "Paste",
        danger: false,
        onConfirm: () => {
          this._activePasteModalBlockId = null;
          send();
        },
        onClose: () => {
          if (this._activePasteModalBlockId === blockId) this._activePasteModalBlockId = null;
          this._restoreTerminalFocus();
        },
      });
    } else {
      send();
    }
  }

  _sendPtyInput(blockId, data, { follow = true } = {}) {
    if (!this.transport || !data) return false;
    const pane = this.panes.get(blockId);
    // Refuse sending keyboard input to unmounted/minimized/copy-mode panes (P1-07)!
    if (!pane || !pane.mounted || this._isCopyMode(pane)) return false;
    this._markOperatorActivity();
    if (this.connState === "connected" && this._isPaneReadyForInput(pane)) {
      if (follow && this.wasm && this.wasm.viewportOffset(pane.handle) > 0) {
        this.wasm.scrollToBottom(pane.handle);
        pane.dirty = true;
      }
      if (follow && (pane.panOverflowY || pane.panOverflowX)) {
        pane.panFollowBottom = true;
        this._followForeignPaneCursor(pane, { revealCursor: true });
      }
      if (!this.transport.sendInput(blockId, data)) {
        if (this._isReauthBuffering(blockId)) {
          this._poisonReauthBuffer(blockId);
        } else if (!pane._warnedNotReady) {
          pane._warnedNotReady = true;
          this._toast("Terminal disconnected — input was not sent", "warn");
        }
        return false;
      }
      return true;
    }
    if (this.reauthPoisoned.has(blockId)) {
      return false;
    }
    if (
      this.reauthBufferable.has(blockId) &&
      (this.connState === "reconnecting" || this.connState === "connecting" || this.connState === "connected")
    ) {
      return this._bufferReauthInput(blockId, data);
    }
    if (!pane._warnedNotReady) {
      pane._warnedNotReady = true;
      this._toast(
        this.connState === "connected"
          ? "Pane is synchronizing — wait a moment before typing"
          : "Terminal disconnected — input was not sent",
        "warn",
      );
    }
    return false;
  }

  _writeClipboard(text) {
    if (this.active && this.windowFocused && this.slots.selected === this && document.hasFocus() && !document.hidden) {
      navigator.clipboard?.writeText(text).catch(() => {});
    }
  }

  // ---- Command Palette & Session Switcher ----

  _openCommandPalette() {
    const win = this._activeWindow();
    const blocks = collectWindowBlocks(win);
    const activeMeta = blocks.find((b) => b.block_id === this.focusedBlockId);
    const activeLabel = sanitizeDisplayText(activeMeta?.label, "shell");

    const items = [
      { category: "Session", label: "New Session", shortcut: "ctrl+alt+n", action: () => this._promptNewSession() },
      { category: "Tab", label: "New Tab", shortcut: "ctrl+alt+t", action: () => this._newWindow(this.activeSessionId) },
      { category: "Tab", label: "Rename Active Tab", shortcut: "ctrl+shift+f2", action: () => {
        if (this.activeWindowId) this._startInlineTabRename(this.activeWindowId);
      } },
      { category: "Tab", label: "Undo Close", shortcut: "ctrl+shift+u", action: () => this._undoClose() },
      { category: "Pane", label: "Split Pane Right", shortcut: "ctrl+shift+d", action: () => this._splitPane("right") },
      { category: "Pane", label: "Split Pane Down", shortcut: "ctrl+alt+d", action: () => this._splitPane("down") },
      { category: "Pane", label: "Split Pane Left", action: () => this._splitPane("left") },
      { category: "Pane", label: "Split Pane Up", action: () => this._splitPane("up") },
      { category: "Pane", label: "New Floating Pane", action: () => this._newFloatingPane() },
      { category: "Pane", label: "Float / Dock Focused Pane", action: () => this._toggleFloatPane(this.focusedBlockId) },
      { category: "Pane", label: "Zoom / Restore Focused Pane", shortcut: "ctrl+shift+enter", action: () => this._zoomBlock(this.focusedBlockId) },
      { category: "Pane", label: "Swap Panes", action: () => this._swapBlocks() },
      { category: "Pane", label: "Detach Pane", action: () => this._detachBlock(this.focusedBlockId) },
      { category: "Pane", label: "Enter Vim Copy Mode", shortcut: "ctrl+shift+x", action: () => this._enterCopyMode() },
      { category: "Pane", label: "Find in Scrollback", shortcut: "ctrl+shift+f", action: () => this._openFindBar() },
      { category: "Pane", label: "Listening Ports…", action: () => this.focusedBlockId && this._openPortsModal(this.focusedBlockId, activeLabel) },
      ...(this.capabilities.programResume !== false
        ? [{ category: "Pane", label: "Program Resume History…", action: () => this.focusedBlockId && this._openResumeModal(this.focusedBlockId, activeLabel) }]
        : []),
      { category: "Pane", label: "Insert Remote Path…", action: () => this.focusedBlockId && this._openDirModal(this.focusedBlockId, "insert") },
      { category: "Pane", label: "Go to Directory…", action: () => this.focusedBlockId && this._openDirModal(this.focusedBlockId, "cd") },
      { category: "View", label: this.revealHeaders ? "Hide extra pane headers" : "Reveal pane headers", action: () => this._toggleHeaders() },
      { category: "View", label: "Toggle Sidebar", shortcut: "ctrl+shift+b", action: () => this._updateSettings({ sidebarOpen: !this.settings.sidebarOpen }) },
      { category: "View", label: "Toggle Density (Comfortable / Compact)", action: () => this._updateSettings({ density: this.settings.density === "compact" ? "comfortable" : "compact" }) },
      { category: "View", label: "Open Settings", shortcut: "ctrl+,", action: () => this._openSettings() },
      ...REX_THEMES.map((t) => ({
        category: "Theme",
        label: `Switch Theme: ${t.name}`,
        detail: t.dark ? "Dark" : "Light",
        action: () => this._updateSettings({ themeId: t.id }),
      })),
      ...this._allWindowSummaries().map((e) => ({
        category: "Tab",
        label: e.windowLabel,
        detail: e.sessionLabel,
        action: () => this._focusWindow(e.sessionId, e.windowId),
      })),
    ];

    this.palette.open({
      title: "Command Palette",
      placeholder: "Type a command, theme, session, or tab…",
      items,
      onClose: () => this._restoreTerminalFocus(),
    });
  }

  _openSessionSwitcher() {
    const items = [];
    for (const e of this._allWindowSummaries()) {
      items.push({
        category: e.sessionLabel,
        label: e.windowLabel,
        detail: e.summary.state !== "idle" ? e.summary.state : "",
        action: () => this._focusWindow(e.sessionId, e.windowId),
      });
    }
    for (const t of this.targets) {
      items.push({
        category: "Host",
        label: sanitizeDisplayText(t.label, t.id),
        detail: t.available ? "Available" : "Offline",
        action: () => this.connectTarget(t.id),
      });
    }
    this.palette.open({
      title: "Switch Session / Find Terminal",
      placeholder: "Jump to any session, tab, or host…",
      items,
      onClose: () => this._restoreTerminalFocus(),
    });
  }

  _openSettings() {
    this.modals.openSettings({
      getSettings: () => this.settings,
      getCustomThemes: () => this.settings.customThemes || [],
      serverInfo: this.serverInfo,
      manifestUrl: this.options.manifestUrl,
      onUpdate: (patch) => this._updateSettings(patch),
      onAddCustomTheme: (theme) => {
        const list = [...(this.settings.customThemes || []), theme];
        this._updateSettings({ customThemes: list });
      },
      onClose: () => this._restoreTerminalFocus(),
    });
  }

  // ---- Keyboard Router (Shortcuts -> Copy Mode -> Terminal PTY) ----

  _handleGlobalKeyDown(ev) {
    if (!this.active || this.slotClosed || this.slots.selected !== this) return;
    if (ev.isComposing || ev.keyCode === 229) return;
    if (this.modals.isOpen() || this.palette.isOpen() || this.ctxMenu.isOpen()) return;
    if (this.inlineRenameWindowId) return;

    const activeEl = document.activeElement;
    // Ignore events targeting elements completely outside this workspace (e.g. host app header inputs).
    if (activeEl && activeEl !== document.body && activeEl !== document.documentElement && !this.rootEl.contains(activeEl)) {
      return;
    }

    const tgt = ev.target;
    if (tgt && tgt !== this.imeEl && (tgt.tagName === "INPUT" || tgt.tagName === "TEXTAREA" || tgt.tagName === "SELECT")) {
      return;
    }

    // Ctrl+1..9 direct tab switch.
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && /^[1-9]$/.test(ev.key)) {
      const wins = getSessionWindows(this._activeView());
      const idx = Number(ev.key) - 1;
      if (wins[idx]) {
        ev.preventDefault();
        this._focusWindow(this.activeSessionId, getWindowId(wins[idx]));
        return;
      }
    }

    const action = matchShortcut(ev, this.settings.shortcuts);
    if (action) {
      if (action === "pane.copy") {
        // Always consume Ctrl+Shift+C so an empty selection NEVER falls through as ^C (SIGINT)!
        ev.preventDefault();
        ev.stopPropagation();
        this._copySelection(this.focusedBlockId);
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      this._dispatchAction(action);
      return;
    }

    // Only forward Shift+PageUp, Copy Mode, and raw PTY keystrokes when focus is on the terminal sink!
    // Focused toolbar/sidebar buttons MUST retain native Enter / Space activation.
    const terminalFocused = activeEl === this.imeEl || activeEl === this.rootEl;
    if (!terminalFocused) return;

    if (ev.shiftKey && !ev.ctrlKey && !ev.altKey && (ev.key === "PageUp" || ev.key === "PageDown")) {
      const pane = this.panes.get(this.focusedBlockId);
      if (pane && this.wasm) {
        ev.preventDefault();
        this.wasm.scrollLines(pane.handle, ev.key === "PageUp" ? -20 : 20);
        pane.dirty = true;
        return;
      }
    }

    this.input.keydown(ev);
  }

  _dispatchAction(action) {
    const wins = getSessionWindows(this._activeView());
    const curIdx = wins.findIndex((w) => getWindowId(w) === this.activeWindowId);

    switch (action) {
      case "client.palette.toggle": this._openCommandPalette(); break;
      case "session.switch": this._openSessionSwitcher(); break;
      case "session.new": this._promptNewSession(); break;
      case "client.tab.new": this._newWindow(this.activeSessionId); break;
      case "client.tab.rename":
        if (this.activeWindowId) this._startInlineTabRename(this.activeWindowId);
        break;
      case "client.tab.previous":
        if (curIdx > 0) this._focusWindow(this.activeSessionId, getWindowId(wins[curIdx - 1]));
        break;
      case "client.tab.next":
        if (curIdx >= 0 && curIdx + 1 < wins.length) this._focusWindow(this.activeSessionId, getWindowId(wins[curIdx + 1]));
        break;
      case "client.tab.move_left":
        if (curIdx > 0) this._moveWindow(this.activeSessionId, getWindowId(wins[curIdx]), curIdx - 1);
        break;
      case "client.tab.move_right":
        if (curIdx >= 0 && curIdx + 1 < wins.length) this._moveWindow(this.activeSessionId, getWindowId(wins[curIdx]), curIdx + 1);
        break;
      case "client.undo_close": this._undoClose(); break;
      case "pane.split_right": this._splitPane("right"); break;
      case "pane.split_down": this._splitPane("down"); break;
      case "pane.focus_left":
      case "pane.focus_right":
      case "pane.focus_up":
      case "pane.focus_down":
        this._focusAdjacentPane(action.replace("pane.focus_", ""));
        break;
      case "pane.zoom": this._zoomBlock(this.focusedBlockId); break;
      case "pane.actions": {
        const p = this.panes.get(this.focusedBlockId);
        if (p) {
          const r = p.el.getBoundingClientRect();
          this._openPaneContextMenu(r.left + 20, r.top + 36, this.focusedBlockId);
        }
        break;
      }
      case "client.close": {
        const win = this._activeWindow();
        const blocks = collectWindowBlocks(win);
        if (blocks.length > 1 && this.focusedBlockId) {
          this._requestCloseBlock(this.focusedBlockId, "pane");
        } else if (win) {
          this._requestCloseWindow(this.activeSessionId, getWindowId(win), this._tabLabel(win, Math.max(0, curIdx)));
        }
        break;
      }
      case "pane.paste": this._pasteFromClipboard(this.focusedBlockId); break;
      case "pane.copy_mode": this._enterCopyMode(this.focusedBlockId); break;
      case "client.search": this._openFindBar(this.focusedBlockId); break;
      case "client.prompt.previous":
      case "client.prompt.next": {
        const pane = this.panes.get(this.focusedBlockId);
        if (pane && this.wasm) {
          this.wasm.jumpPrompt(pane.handle, action === "client.prompt.previous");
          pane.dirty = true;
        }
        break;
      }
      case "pane.reconnect":
        if (this.focusedBlockId) this._reconnectBlock(this.focusedBlockId);
        break;
      case "client.sidebar.toggle":
        this._updateSettings({ sidebarOpen: !this.settings.sidebarOpen });
        break;
      case "client.activity.toggle":
        this._groupActivity(this.settings.sidebarTab === "state" && this.settings.sidebarOpen ? "sessions" : "state");
        break;
      case "client.settings": this._openSettings(); break;
      case "client.history.back": this._navigateHistory(-1); break;
      case "client.history.forward": this._navigateHistory(1); break;
      case "client.zoom.in": this._updateSettings({ uiScale: Math.min(1.5, +((this.settings.uiScale || 1) + 0.1).toFixed(1)) }); break;
      case "client.zoom.out": this._updateSettings({ uiScale: Math.max(0.7, +((this.settings.uiScale || 1) - 0.1).toFixed(1)) }); break;
      case "client.zoom.reset": this._updateSettings({ uiScale: 1.0 }); break;
      default: break;
    }
  }

  _focusAdjacentPane(dir) {
    const curPane = this.panes.get(this.focusedBlockId);
    if (!curPane) return;
    const curRect = curPane.el.getBoundingClientRect();
    let bestId = null;
    let bestScore = Infinity;
    for (const [bid, p] of this.panes.entries()) {
      if (!p.mounted || bid === this.focusedBlockId) continue;
      const r = p.el.getBoundingClientRect();
      let gap = -1, ov = 0, dist = 0;
      if (dir === "left" && r.right <= curRect.left + 4) {
        gap = curRect.left - r.right;
        ov = Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top);
        dist = Math.abs((curRect.top + curRect.bottom) - (r.top + r.bottom)) * 0.5;
      } else if (dir === "right" && r.left >= curRect.right - 4) {
        gap = r.left - curRect.right;
        ov = Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top);
        dist = Math.abs((curRect.top + curRect.bottom) - (r.top + r.bottom)) * 0.5;
      } else if (dir === "up" && r.bottom <= curRect.top + 4) {
        gap = curRect.top - r.bottom;
        ov = Math.min(curRect.right, r.right) - Math.max(curRect.left, r.left);
        dist = Math.abs((curRect.left + curRect.right) - (r.left + r.right)) * 0.5;
      } else if (dir === "down" && r.top >= curRect.bottom - 4) {
        gap = r.top - curRect.bottom;
        ov = Math.min(curRect.right, r.right) - Math.max(curRect.left, r.left);
        dist = Math.abs((curRect.left + curRect.right) - (r.left + r.right)) * 0.5;
      }
      if (gap < 0) continue;
      const score = (ov > 2 ? 0 : 10_000) + gap * 4 + dist;
      if (score < bestScore) {
        bestScore = score;
        bestId = bid;
      }
    }
    if (bestId) this._focusBlock(bestId);
  }

  _toast(message, tone = "info") {
    if (this.slotClosed) return;
    if (this.onToast && this.slots.selected === this) {
      this.onToast(message, tone);
      return;
    }
    const t = el("div", { class: `rr-toast ${tone}`, text: message });
    this.toastHostEl.appendChild(t);
    setTimeout(() => t.remove(), 3500);
  }

  _disposePane(blockId) {
    this.reauthBufferable.delete(blockId);
    this.reauthPoisoned.delete(blockId);
    this.reauthWarnedBlocks.delete(blockId);
    this.reauthInputQueue.delete(blockId);
    const pane = this.panes.get(blockId);
    if (!pane) return;
    clearTimeout(pane.syncTimer);
    pane.canvasAbort?.abort();
    pane.renderer?.dispose();
    if (this.wasm) this.wasm.freeTerminal(pane.handle);
    pane.el.remove();
    this.panes.delete(blockId);
  }

  _disposeAllPanes() {
    for (const bid of [...this.panes.keys()]) this._disposePane(bid);
  }

  // ---- Public Lifecycle API (for embedding host applications) ----

  // Single-choice prompts from the embedding host use the same keyboard and
  // resize behavior as the switcher. Choice IDs remain opaque to the terminal.
  choose(title, choices) {
    const slot = this.slots.selected;
    if (!slot?.active || slot.slotClosed || slot.modals.isOpen() || slot.palette.isOpen() ||
        slot.inlineRenameWindowId || !Array.isArray(choices) || !choices.length) return Promise.resolve(null);
    slot.ctxMenu.close();
    slot._resetInput();
    return new Promise(resolve => {
      slot.palette.open({
        title: sanitizeDisplayText(title, "Choose an option"),
        placeholder: "Filter choices…",
        items: choices.map(({ id, label }) => ({
          label: sanitizeDisplayText(label, "Option"), category: "Choice", action: () => resolve(id),
        })),
        onClose: () => {
          slot._restoreTerminalFocus();
          // An activation closes the palette just before its action runs.
          queueMicrotask(() => resolve(null));
        },
      });
    });
  }

  get disposed() { return this.slots.items.length === 0; }

  onActivate() {
    for (const slot of this.slots.items) slot._activateSlot();
  }

  _activateSlot() {
    this.active = true;
    this._paintFocus();
    this._syncVisualViewport();
    this.fitAllVisiblePanes();
    for (const p of this.panes.values()) p.dirty = true;
    if (this.slots.selected !== this) return;
    if (this.settings.keepKeyboardOpen && this._keyboardWanted) this._showKeyboard();
    else this._restoreTerminalFocus();
  }

  onDeactivate() {
    for (const slot of this.slots.items) slot._deactivateSlot();
  }

  _deactivateSlot() {
    this.active = false;
    this._paintFocus();
    this._resetInput();
    if (!this.settings.keepKeyboardOpen) this._keyboardWanted = false;
    this._closeSlotModals();
    if (document.activeElement === this.imeEl) this.imeEl.blur();
    this._syncVisualViewport();
  }

  closeModals() {
    return this.slots.items.map(slot => slot._closeSlotModals()).some(Boolean);
  }

  _closeSlotModals() {
    let closed = false;
    if (this.ctxMenu.isOpen()) { this.ctxMenu.close(true); closed = true; }
    if (this.palette.isOpen()) { this.palette.close(); closed = true; }
    if (this.modals.isOpen()) { this.modals.close(); closed = true; }
    this._activePasteModalBlockId = null;
    return closed;
  }

  refreshThemeAndFit() {
    for (const slot of this.slots.items) slot._applySettingsToDom();
  }

  getThemeId() {
    return this.slots.selected?.settings.themeId || "midnight";
  }

  setThemeId(themeId) {
    if (themeId && themeId !== this.getThemeId()) this.slots.selected?._updateSettings({ themeId });
  }

  getAttentionSummary({ includeActive = false } = {}) {
    return this.slots.summary(includeActive);
  }

  dispose() {
    for (const slot of this.slots.items) slot._disposeSlot();
    this.slots.items.length = 0;
    this.slots.selected = null;
    this.slots.frame.remove();
  }

  _disposeSlot() {
    this.slotClosed = true;
    this._closeSlotModals();
    this.connGen++;
    this._syncVisualViewport();
    this.input.dispose();
    cancelAnimationFrame(this.rafId);
    cancelAnimationFrame(this._chromeRaf);
    cancelAnimationFrame(this._resizeRaf);
    cancelAnimationFrame(this._vvRaf);
    clearTimeout(this.reconnectTimer);
    window.removeEventListener("keydown", this._onKeyDown, true);
    window.removeEventListener("mouseup", this._onMouseUp);
    clearTimeout(this._settleTimer);
    window.removeEventListener("keyup", this._onKeyUp, true);
    window.removeEventListener("resize", this._onVisualViewportChange);
    window.removeEventListener("orientationchange", this._onVisualViewportChange);
    window.removeEventListener("blur", this._onFocusLoss);
    window.removeEventListener("focus", this._onFocusGain);
    document.removeEventListener("focusin", this._onFocusChange);
    document.removeEventListener("focusout", this._onFocusChange);
    document.removeEventListener("visibilitychange", this._onVisibility);
    if (typeof window !== "undefined" && window.visualViewport && this._onVisualViewportChange) {
      window.visualViewport.removeEventListener("resize", this._onVisualViewportChange);
      window.visualViewport.removeEventListener("scroll", this._onVisualViewportChange);
    }
    this.resizeObserver?.disconnect();
    this.transport?.disconnect();
    this._disposeAllPanes();
    this.keyBar?.dispose();
    this.ctxMenu.dispose();
    this.palette.dispose();
    this.modals.dispose();
    this.rootEl.remove();
  }
}
