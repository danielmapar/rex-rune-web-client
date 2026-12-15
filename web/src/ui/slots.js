import { watchDeployment } from "../updates.js";
// A slot owns its own transport, WASM handles and subscription generations.
// Window and block IDs are only meaningful inside that connection.
import { el, setChildren } from "./dom.js";
import { applyThemeCssVars } from "../themes.js";
import { sanitizeDisplayText } from "../protocol.js";

export class WorkspaceSlots {
  constructor(container) {
    this.container = container;
    this.items = [];
    this.selected = null;
    this.grid = el("div", { class: "rr-slots" });
    this.pins = el("nav", { class: "rr-pins", "aria-label": "Pinned tabs" });
    this.frame = el("div", { class: "rr-workspace" }, this.pins, this.grid);
    this.selectionEpoch = 0;
    this.nextId = 1;
  }

  // Each connection has isolated WASM state, but painting follows one display clock.
  startRendering() {
    if (this.rendering) return;
    this.rendering = true;
    const url = this.selected?.options.manifestUrl;
    if (url) this.stopUpdates = watchDeployment(this, url);
    this.requestFrame();
  }

  // A quiet terminal with a steady cursor needs no animation frames.
  // Coalesce writes from all slots and wake only at a blink boundary.
  requestFrame() {
    if (!this.rendering || this.frameRequest != null) return;
    clearTimeout(this.blinkTimer);
    this.frameRequest = requestAnimationFrame(now => {
      this.frameRequest = null;
      for (const slot of this.items) slot.renderFrame(now);
      const slot = this.selected;
      const clock = slot?.cursorClock;
      if (this.frameRequest == null && slot?.active && clock.pane?.overlayActive && clock.pane.mounted) {
        const half = clock.period / 2;
        const delay = half - Math.max(0, performance.now() - clock.start) % half;
        this.blinkTimer = setTimeout(() => this.requestFrame(), Math.ceil(delay));
      }
    });
  }

  stopRendering() {
    this.rendering = false;
    this.stopUpdates?.();
    clearTimeout(this.blinkTimer);
    cancelAnimationFrame(this.frameRequest);
    this.frameRequest = null;
  }

  fitViewport(slot, open, top, height) {
    const multi = this.items.length > 1;
    const reset = { position: "", top: "", left: "", width: "", height: "", flex: "" };
    // Position the whole grid once. A keyboard can pan the visual viewport
    // and an embed may already start below the visible top of the document.
    if (multi) Object.assign(slot.rootEl.style, reset);
    if (slot !== this.selected) return;
    const target = multi ? this.frame : slot.rootEl;
    if (!open) {
      Object.assign(target.style, reset);
      return;
    }
    const bounds = this.container.getBoundingClientRect();
    const y = Math.max(top, bounds.top);
    Object.assign(target.style, {
      position: "fixed", top: y + "px", left: bounds.left + "px", width: bounds.width + "px",
      height: Math.max(0, top + height - y) + "px", flex: "0 0 auto",
    });
  }

  register(slot) {
    this.items.push(slot);
    this.selected ??= slot;
    slot.slotId = this.nextId++;
    slot.pinned = new Map();
    for (const event of ["focusin", "pointerdown"]) {
      slot.rootEl.addEventListener(event, () => this.select(slot), true);
    }
  }

  select(slot) {
    if (slot === this.selected || slot.slotClosed) return;
    const previous = this.selected;
    this.selected = slot;
    this.selectionEpoch++;
    previous?._closeSlotModals();
    previous?._resetInput();
    previous?._paintFocus();
    previous?._syncVisualViewport();
    slot._paintFocus();
    slot._updateDocumentTitle();
    slot._emitState();
    slot._syncVisualViewport();
    this.renderPins();
  }

  add(source, targetId) {
    if (this.items.length >= 4 || source.slotClosed) return;
    const transport = source.transport.fork();
    if (!transport || this.items.some(item => item.transport === transport)) {
      throw new Error("A workspace slot needs an independent transport");
    }
    const host = el("div", { class: "rr-slot" });
    const slot = source._createSlot(host, transport, targetId);
    this.layout();
    this.select(slot);
    slot._restoreTerminalFocus();
  }

  swap(a, b) {
    const i = this.items.indexOf(a), j = this.items.indexOf(b);
    if (i < 0 || j < 0) return;
    [this.items[i], this.items[j]] = [b, a];
    this.layout();
    a._restoreTerminalFocus();
  }

  close(slot) {
    if (this.items.length < 2 || slot.slotClosed) return;
    this.items.splice(this.items.indexOf(slot), 1);
    slot._closeSlotModals();
    slot._disposeSlot();
    if (this.selected === slot) this.select(this.items[0]);
    this.layout();
    this.selected._restoreTerminalFocus();
    this.selected._emitAttentionSummary();
  }

  layout() {
    const multi = this.items.length > 1;
    if (multi) {
      setChildren(this.grid, ...this.items.map(slot => {
        if (slot.container === this.container) {
          slot.container = el("div", { class: "rr-slot" }, slot.rootEl);
        }
        return slot.container;
      }));
      if (!this.frame.isConnected) setChildren(this.container, this.frame);
    } else {
      const only = this.items[0];
      only.container = this.container;
      setChildren(this.container, only.rootEl);
    }
    for (const slot of this.items) {
      slot.rootEl.classList.toggle("in-slot", multi);
      slot._renderChrome();
      slot._updatePaneHeaders();
      slot._syncVisualViewport();
      slot._scheduleFit();
    }
  }

  renderPins() {
    if (!this.selected || this.items.length < 2) return;
    applyThemeCssVars(this.frame, this.selected._currentTheme());
    const focusedPin = this.pins.contains(document.activeElement) && document.activeElement.dataset.pin;
    const buttons = this.items.flatMap(slot => slot.pinButtons());
    this.pins.hidden = !buttons.length;
    setChildren(this.pins, ...buttons);
    if (focusedPin) buttons.find(btn => btn.dataset.pin === focusedPin)?.focus({ preventScroll: true });
  }

  summary(includeActive) {
    let waiting = 0, errors = 0;
    for (const slot of this.items) {
      const counts = slot.activity.globalSummary(slot._allWindowSummaries(), includeActive ? null : slot.activeWindowId);
      waiting += counts.waiting;
      errors += counts.errors;
    }
    return { waiting, errors, totalAttention: waiting + errors, severity: errors ? "crit" : waiting ? "warn" : "ok" };
  }

  openMenu(slot, button) {
    const { left, bottom } = button.getBoundingClientRect();
    const others = this.items.filter(item => item !== slot);
    const hasPane = Boolean(slot.focusedBlockId && slot.connState === "connected");
    const choices = slot.targets.filter(t => t.available !== false);
    const targetLabel = t => sanitizeDisplayText(t.label, t.id);
    slot.ctxMenu.open({
      x: left, y: bottom + 4, ariaLabel: "Workspace actions",
      onClose: () => slot._restoreTerminalFocus(),
      items: [
        { id: "slot.switch", label: "Switch session or host…", shortcut: "ctrl+k", action: () => slot._openSessionSwitcher() },
        { id: "slot.right", label: "Split pane right", icon: "splitH", disabled: !hasPane, action: () => slot._splitPane("right") },
        { id: "slot.down", label: "Split pane down", icon: "splitV", disabled: !hasPane, action: () => slot._splitPane("down") },
        { id: "slot.reveal", label: slot.revealHeaders ? "Hide extra pane headers" : "Reveal pane headers", action: () => slot._toggleHeaders() },
        { id: "slot.settings", label: "Settings", icon: "settings", action: () => slot._openSettings() },
        ...(typeof slot.transport?.fork === "function" && choices.length && this.items.length < 4 ? [
          { heading: "Add workspace slot" },
          ...choices.map(t => ({ id: "slot.add", label: targetLabel(t), icon: "plus", action: () => this.add(slot, t.id) })),
        ] : []),
        ...others.map(item => ({
          id: "slot.swap", label: "Swap with slot " + (this.items.indexOf(item) + 1) + " · " + item.hostLabel(),
          action: () => this.swap(slot, item),
        })),
        others.length && { divider: true },
        others.length && { id: "slot.close", label: "Close slot (keep running)", icon: "close", action: () => this.close(slot) },
      ],
    });
  }
}
