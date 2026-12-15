import { MODE_CURSOR_VISIBLE, MODE_CURSOR_STEADY } from "./wasm-bridge.js";

export const WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900];

export function styleWeight(style) {
  const name = String(style || "").toLowerCase().replace(/[ -]/g, "");
  for (const [word, weight] of [["thin", 100], ["extralight", 200], ["light", 300], ["medium", 500],
    ["semibold", 600], ["demi", 600], ["extrabold", 800], ["black", 900], ["heavy", 900], ["bold", 700]]) {
    if (name.includes(word)) return weight;
  }
  return 400;
}

export function fontOptions(settings) {
  const { fontStyle, fontWeight, boldWeight, fontItalic, fontFamily, fontSize, lineHeight, padding } = settings;
  const weight = WEIGHTS.includes(fontWeight) ? fontWeight : styleWeight(fontStyle);
  const choices = Array.isArray(settings.fontWeights) ? WEIGHTS.filter(w => settings.fontWeights.includes(w)) : WEIGHTS;
  const target = Math.min(900, weight + 300);
  const heavier = choices.filter(w => w > weight).sort((a, b) => Math.abs(target - a) - Math.abs(target - b));
  const fallback = String(settings.fallbackFonts || "").split(",").map(name => name.trim())
    .filter(name => /^[\p{L}\p{N} _.-]{1,80}$/u.test(name)).slice(0, 8).map(name => JSON.stringify(name));
  return {
    fontFamily: fallback.length ? [fontFamily.replace(/,\s*monospace$/, ""), ...fallback, "monospace"].join(", ") : fontFamily,
    fontSize, lineHeight, padding, weight,
    bold: WEIGHTS.includes(boldWeight) ? boldWeight : heavier[0] ?? weight,
    italic: fontItalic ?? /italic|oblique/i.test(fontStyle),
  };
}

export function fontSpec(renderer, style, scale = 1) {
  const weight = style & 1 ? renderer.bold : renderer.weight;
  return ((style & 2) || renderer.italic ? "italic " : "") + weight + " " +
    renderer.fontSize * scale + "px " + renderer.fontFamily;
}

export function blinkPeriod({ blinkSpeed, blinkMs }) {
  switch (blinkSpeed) {
    case "slow": return 1600;
    case "normal": return 1000;
    case "fast": return 600;
    case "custom": return Math.max(400, Math.min(10000, Number(blinkMs) || 1000));
    default: return 0;
  }
}

// Both renderers use the same grid, backing-store and pointer geometry.
// Subclasses supply font measurement and the drawing-context resize.
export class TerminalViewport {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.fontFamily = opts.fontFamily || "'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, monospace";
    this.weight = opts.weight ?? 400;
    this.bold = opts.bold ?? 700;
    this.italic = opts.italic ?? false;
    this.fontSize = opts.fontSize || 13.5;
    this.lineHeight = opts.lineHeight || 1.25;
    this.paddingPx = opts.padding ?? 8;
    this.dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
    this.cols = 80;
    this.rows = 24;
    this.panX = 0;
    this.panY = 0;
    this._needsRepaint = true;
  }

  invalidate() {
    this._needsRepaint = true;
  }

  /** Rebuild the glyph atlas only when the font changes. */
  setFont({ fontFamily, fontSize, lineHeight, padding,
    weight = this.weight, bold = this.bold, italic = this.italic } = {}) {
    const styleChanged = this.weight !== weight || this.bold !== bold || this.italic !== italic;
    this.weight = weight;
    this.bold = bold;
    this.italic = italic;
    const nextFamily = fontFamily || this.fontFamily;
    const nextSize = fontSize || this.fontSize;
    const nextLH = lineHeight || this.lineHeight;
    const nextPad = typeof padding === "number" ? padding : this.paddingPx;
    const fontChanged = styleChanged || nextFamily !== this.fontFamily || nextSize !== this.fontSize || nextLH !== this.lineHeight;
    const padChanged = nextPad !== this.paddingPx;
    if (!fontChanged && !padChanged) return false;
    this.fontFamily = nextFamily;
    this.fontSize = nextSize;
    this.lineHeight = nextLH;
    this.paddingPx = nextPad;
    if (fontChanged) {
      this._rebuildMetricsAndAtlas();
    } else {
      this._uploadOrigin?.();
    }
    this._needsRepaint = true;
    return true;
  }

  /** Refreshes DPR metrics & glyph atlas if devicePixelRatio changed since last render. */
  syncDpr() {
    const nextDpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
    if (Math.abs(nextDpr - this.dpr) > 0.01) {
      this._rebuildMetricsAndAtlas();
      this._needsRepaint = true;
      return true;
    }
    return false;
  }

  /** Total CSS pixel footprint of a terminal grid (used for foreign-owner viewport panning). */
  getGridCssSize(cols = this.cols, rows = this.rows) {
    const c = Math.max(1, Math.min(1000, Number(cols) || this.cols));
    const r = Math.max(1, Math.min(500, Number(rows) || this.rows));
    return {
      width: Math.ceil(c * this.cellCssW + this.paddingPx * 2),
      height: Math.ceil(r * this.cellCssH + this.paddingPx * 2),
    };
  }

  /** Update the pan offset in CSS pixels without reallocating the backing canvas. */
  setPanOffset(panX, panY) {
    const nx = Math.max(0, Number(panX) || 0);
    const ny = Math.max(0, Number(panY) || 0);
    if (Math.abs(nx - this.panX) < 0.25 && Math.abs(ny - this.panY) < 0.25) return false;
    this.panX = nx;
    this.panY = ny;
    this._uploadOrigin?.();
    this._needsRepaint = true;
    return true;
  }

  /** Refresh screen density before fitting the grid and resizing the backing store. */
  fitToContainer(cssWidth, cssHeight) {
    this.syncDpr();
    this.setPanOffset(0, 0);
    const pad = this.paddingPx;
    const availW = Math.max(32, cssWidth - pad * 2);
    const availH = Math.max(24, cssHeight - pad * 2);
    const cols = Math.max(4, Math.min(1000, Math.floor(availW / this.cellCssW)));
    const rows = Math.max(2, Math.min(500, Math.floor(availH / this.cellCssH)));
    return { cols, rows, repaint: this.resizeCanvas(cssWidth, cssHeight, cols, rows) };
  }

  resizeCanvas(cssWidth, cssHeight, cols, rows) {
    this.syncDpr();
    cols = Math.max(1, Math.min(1000, cols));
    rows = Math.max(1, Math.min(500, rows));
    const physW = Math.max(1, Math.round(cssWidth * this.dpr));
    const physH = Math.max(1, Math.round(cssHeight * this.dpr));
    if (this.canvas.width !== physW || this.canvas.height !== physH) {
      this.canvas.width = physW;
      this.canvas.height = physH;
    } else if (!this._needsRepaint && this.cols === cols && this.rows === rows) return false;
    this.cols = cols;
    this.rows = rows;
    this._resizeContext(physW, physH);
    this._needsRepaint = true;
    return true;
  }

  pointToCell(offsetX, offsetY) {
    const col = Math.max(0, Math.min(this.cols - 1, Math.floor((offsetX + this.panX - this.paddingPx) / this.cellCssW)));
    const row = Math.max(0, Math.min(this.rows - 1, Math.floor((offsetY + this.panY - this.paddingPx) / this.cellCssH)));
    return { row, col };
  }
}

// Driven by the workspace animation frame. Keep only the focused row and
// ignore renderer-owned atlas indices (the fourth word of each cell).
export class CursorClock {
  constructor() {
    this.reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  }

  reset() { this.start = performance.now(); }

  tick(slot, pane, focused, now) {
    const { settings, wasm } = slot;
    const period = focused && !document.hidden && !this.reduced.matches ? blinkPeriod(settings) : 0;
    const previous = pane.overlayActive;
    pane.prepared = false;
    if (!period) {
      pane.cursorOff = false;
      pane.overlayActive = false;
      if (this.pane === pane) this.pane = null;
    } else {
      if (this.pane !== pane || pane.dirty || this.period !== period) {
        const cm = wasm.cursorAndModes(pane.handle);
        const permitted = cm.x < pane.cols && cm.y < pane.rows && !cm.copyModeActive && (cm.modes & MODE_CURSOR_VISIBLE) &&
          (settings.forceCursor || !(cm.modes & MODE_CURSOR_STEADY)) && !wasm.viewportOffset(pane.handle);
        if (this.pane !== pane || this.period !== period || this.x !== cm.x || this.y !== cm.y ||
            this.permitted !== permitted) this.start = now;
        this.pane = pane;
        this.x = cm.x;
        this.y = cm.y;
        this.period = period;
        this.permitted = permitted;
        if (permitted) {
          this.position(pane, settings.forceCursor ? settings.cursorShape : cm.cursorStyle);
          wasm.prepareRender(pane.handle);
          pane.prepared = true;
          const cells = wasm.cellsView(pane.handle);
          const width = pane.cols * 4;
          const row = cells.subarray(cm.y * width, (cm.y + 1) * width);
          if (this.row?.length !== row.length) this.row = new Uint32Array(row.length);
          for (let i = 0; i < row.length; i++) {
            if ((i & 3) !== 3 && row[i] !== this.row[i]) {
              this.start = now;
              this.row.set(row);
              break;
            }
          }
        }
      }
      pane.overlayActive = Boolean(this.permitted);
      pane.cursorOff = Boolean(this.permitted && (now - this.start) % period >= period / 2);
    }
    const visible = pane.overlayActive && !pane.cursorOff;
    if (pane.cursorEl && pane.cursorEl.hidden === visible) pane.cursorEl.hidden = !visible;
    if (focused && slot.modals.isOpen()) {
      const preview = slot.rootEl.querySelector(".rr-cursor-preview");
      if (preview) preview.style.visibility = pane.cursorOff ? "hidden" : "visible";
    }
    return Boolean(previous) !== pane.overlayActive;
  }

  // Position in the scrolling spacer so a blink changes only one composited
  // cell. Hidden, unfocused and copy-mode cursors still use the renderer.
  position(pane, shape) {
    if (!pane.cursorEl) {
      pane.cursorEl = document.createElement("span");
      pane.cursorEl.className = "rr-blink";
      pane.cursorEl.setAttribute("aria-hidden", "true");
      pane.spacerEl.appendChild(pane.cursorEl);
    }
    const { paddingPx: pad, cellCssW: w, cellCssH: h } = pane.renderer;
    Object.assign(pane.cursorEl.style, {
      left: pad + this.x * w + "px",
      top: pad + this.y * h + (shape === 2 ? h - 2 : 0) + "px",
      width: (shape === 3 ? 2 : w) + "px",
      height: (shape === 2 ? 2 : h) + "px",
      opacity: shape === 1 ? "0.45" : "1",
    });
  }
}
