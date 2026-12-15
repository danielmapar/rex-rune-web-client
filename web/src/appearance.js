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
