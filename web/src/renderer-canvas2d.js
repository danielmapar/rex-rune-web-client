// High-DPI 2-Pass Run-Batched Canvas2D fallback renderer with full visual parity:
// - Pass 1 paints all cell backgrounds (including wide CJK/emoji trailing cells) so wide glyphs are never clipped
// - Pass 2 batches contiguous narrow monospace runs sharing (fg, style, dim) into single fillText calls for low p99 latency
// - Supports underline, dim, strikethrough, and DECSCUSR block/underline/bar/hollow-unfocused cursors

import { MODE_CURSOR_VISIBLE } from "./wasm-bridge.js";
import { DEFAULT_THEME } from "./renderer-webgl2.js";

function unpackColor(encoded, defCss, ansi) {
  const tag = encoded >>> 24;
  if (tag === 0) return defCss;
  if (tag === 1) return ansi[encoded & 15];
  const r = (encoded >>> 16) & 255;
  const g = (encoded >>> 8) & 255;
  const b = encoded & 255;
  return `rgb(${r},${g},${b})`;
}

export class Canvas2DTerminalRenderer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });
    if (!this.ctx) {
      throw new Error("Canvas2D context unavailable");
    }
    this.fontFamily = opts.fontFamily || "'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, monospace";
    this.fontSize = opts.fontSize || 13.5;
    this.lineHeight = opts.lineHeight || 1.25;
    this.paddingPx = opts.padding ?? 8;
    this.theme = opts.theme || DEFAULT_THEME;
    this.cols = 80;
    this.rows = 24;
    this.panX = 0;
    this.panY = 0;
    this._needsRepaint = true;
    this._fonts = ["", "", "", ""];
    this._styleBatchable = [false, false, false, false];
    this._measure();
  }

  _measure() {
    // At most 160 box/block glyphs per style. Re-measure on font or DPI changes.
    this._boxAdvances = Array.from({ length: 4 }, () => new Int8Array(160));
    this.dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
    for (let s = 0; s < 4; s++) {
      const bold = (s & 1) ? "700 " : "400 ";
      const italic = (s & 2) ? "italic " : "";
      this._fonts[s] = `${italic}${bold}${this.fontSize}px ${this.fontFamily}`;
    }
    this.ctx.font = this._fonts[0];
    // Preserve exact fractional monospace advance (never Math.ceil!) so run-batched fillText stays pixel-locked to cell grid.
    const measured = this.ctx.measureText("MMMMMMMMMM").width / 10;
    this.cellCssW = Math.max(6, Number.isFinite(measured) && measured > 0 ? measured : this.fontSize * 0.6);
    this.cellCssH = Math.max(10, Math.ceil(this.fontSize * this.lineHeight));
    for (let s = 0; s < 4; s++) {
      this.ctx.font = this._fonts[s];
      const mAdv = this.ctx.measureText("MMMMMMMMMM").width / 10;
      const iAdv = this.ctx.measureText("iiiiiiiiii").width / 10;
      this._styleBatchable[s] =
        Number.isFinite(mAdv) &&
        Number.isFinite(iAdv) &&
        Math.abs(mAdv - this.cellCssW) < 0.05 &&
        Math.abs(iAdv - this.cellCssW) < 0.05;
    }
  }

  setFont({ fontFamily, fontSize, lineHeight, padding } = {}) {
    const nextFamily = fontFamily || this.fontFamily;
    const nextSize = fontSize || this.fontSize;
    const nextLH = lineHeight || this.lineHeight;
    const nextPad = typeof padding === "number" ? padding : this.paddingPx;
    if (nextFamily === this.fontFamily && nextSize === this.fontSize && nextLH === this.lineHeight && nextPad === this.paddingPx) {
      return false;
    }
    this.fontFamily = nextFamily;
    this.fontSize = nextSize;
    this.lineHeight = nextLH;
    this.paddingPx = nextPad;
    this._measure();
    this._needsRepaint = true;
    return true;
  }

  setTheme(theme) {
    this.theme = theme;
    this._needsRepaint = true;
  }

  invalidate() {
    this._needsRepaint = true;
  }

  syncDpr() {
    const nextDpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
    if (Math.abs(nextDpr - this.dpr) > 0.01) {
      this._measure();
      return true;
    }
    return false;
  }

  getGridCssSize(cols = this.cols, rows = this.rows) {
    const c = Math.max(1, Math.min(1000, Number(cols) || this.cols));
    const r = Math.max(1, Math.min(500, Number(rows) || this.rows));
    return {
      width: Math.ceil(c * this.cellCssW + this.paddingPx * 2),
      height: Math.ceil(r * this.cellCssH + this.paddingPx * 2),
    };
  }

  setPanOffset(panX, panY) {
    const nx = Math.max(0, Number(panX) || 0);
    const ny = Math.max(0, Number(panY) || 0);
    if (Math.abs(nx - this.panX) < 0.25 && Math.abs(ny - this.panY) < 0.25) return false;
    this.panX = nx;
    this.panY = ny;
    this._needsRepaint = true;
    return true;
  }

  fitToContainer(cssWidth, cssHeight) {
    this._measure();
    this.panX = 0;
    this.panY = 0;
    const pad = this.paddingPx;
    const cols = Math.max(4, Math.min(1000, Math.floor(Math.max(32, cssWidth - pad * 2) / this.cellCssW)));
    const rows = Math.max(2, Math.min(500, Math.floor(Math.max(24, cssHeight - pad * 2) / this.cellCssH)));
    this.resizeCanvas(cssWidth, cssHeight, cols, rows);
    return { cols, rows };
  }

  resizeCanvas(cssWidth, cssHeight, cols, rows) {
    this._measure();
    this.cols = Math.max(1, Math.min(1000, cols));
    this.rows = Math.max(1, Math.min(500, rows));
    const physW = Math.max(1, Math.round(cssWidth * this.dpr));
    const physH = Math.max(1, Math.round(cssHeight * this.dpr));
    if (this.canvas.width !== physW || this.canvas.height !== physH) {
      this.canvas.width = physW;
      this.canvas.height = physH;
    }
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this._needsRepaint = true;
  }

  pointToCell(offsetX, offsetY) {
    const col = Math.max(0, Math.min(this.cols - 1, Math.floor((offsetX + this.panX - this.paddingPx) / this.cellCssW)));
    const row = Math.max(0, Math.min(this.rows - 1, Math.floor((offsetY + this.panY - this.paddingPx) / this.cellCssH)));
    return { row, col };
  }

  render(wasm, handle, { focused = true, force = false } = {}) {
    const updated = wasm.prepareRender(handle);
    if (!updated && !force && !this._needsRepaint) return false;
    this._needsRepaint = false;

    const cells = wasm.cellsView(handle);
    const maxCells = cells.length >>> 2;
    const cm = wasm.cursorAndModes(handle);
    const ctx = this.ctx;
    const { bg: defBg, fg: defFg, ansi, selectionBg, warning, accent, cursor } = this.theme;
    const cw = this.cellCssW;
    const ch = this.cellCssH;
    const pad = this.paddingPx;

    const viewW = this.canvas.width / this.dpr;
    const viewH = this.canvas.height / this.dpr;
    ctx.fillStyle = defBg;
    ctx.fillRect(0, 0, viewW, viewH);
    ctx.save();
    if (this.panX || this.panY) {
      const tx = Math.round(this.panX * this.dpr) / this.dpr;
      const ty = Math.round(this.panY * this.dpr) / this.dpr;
      ctx.translate(-tx, -ty);
    }
    ctx.textBaseline = "middle";

    let curFontStyle = -1;
    let curFillStyle = defBg;
    let curAlpha = 1;

    const firstRow = Math.max(0, Math.floor((this.panY - pad) / ch));
    const lastRow = Math.min(this.rows - 1, Math.ceil((this.panY + viewH - pad) / ch));

    for (let r = firstRow; r <= lastRow; r++) {
      const rowBase = r * this.cols;
      if (rowBase >= maxCells) break;
      const rowCols = Math.min(this.cols, maxCells - rowBase);
      const y = pad + r * ch;

      // Pass 1: Background spans (covers wide trailing cells cleanly BEFORE any glyph text is drawn!).
      let bgStart = -1;
      let bgColor = defBg;
      for (let c = 0; c <= rowCols; c++) {
        let cellBg = defBg;
        if (c < rowCols) {
          const off = (rowBase + c) * 4;
          const flags = cells[off] >>> 21;
          cellBg = (flags & 16)
            ? unpackColor(cells[off + 1], defFg, ansi)
            : unpackColor(cells[off + 2], defBg, ansi);
          if (flags & 512) cellBg = warning || "#E3B341";
          if (flags & 1024) cellBg = accent || "#58A6FF";
          if (flags & 256) cellBg = selectionBg || "#264F78";
        }
        if (cellBg !== bgColor) {
          if (bgStart >= 0 && bgColor !== defBg) {
            if (curAlpha !== 1) { ctx.globalAlpha = 1; curAlpha = 1; }
            if (curFillStyle !== bgColor) { ctx.fillStyle = bgColor; curFillStyle = bgColor; }
            ctx.fillRect(pad + bgStart * cw, y, (c - bgStart) * cw + 0.5, ch + 0.5);
          }
          bgColor = cellBg;
          bgStart = cellBg !== defBg ? c : -1;
        }
      }

      // Pass 2: Run-batched foreground glyphs + decorations (avoids per-cell ctx.font / fillText churn).
      let runStart = -1;
      let runText = "";
      let runFg = "";
      let runStyle = 0;
      let runDim = false;
      let runUl = false;
      let runStrike = false;

      const flushRun = () => {
        if (runStart < 0) return;
        const alpha = runDim ? 0.62 : 1;
        if (curAlpha !== alpha) { ctx.globalAlpha = alpha; curAlpha = alpha; }
        if (curFontStyle !== runStyle) { ctx.font = this._fonts[runStyle]; curFontStyle = runStyle; }
        if (curFillStyle !== runFg) { ctx.fillStyle = runFg; curFillStyle = runFg; }
        const rx = pad + runStart * cw;
        ctx.fillText(runText, rx, y + ch * 0.52);
        const rw = runText.length * cw;
        if (runUl) ctx.fillRect(rx, y + ch - 2, rw, 1.2);
        if (runStrike) ctx.fillRect(rx, y + ch * 0.52, rw, 1.2);
        runStart = -1;
        runText = "";
      };

      for (let c = 0; c < rowCols; c++) {
        const off = (rowBase + c) * 4;
        const cpFlags = cells[off];
        const cp = cpFlags & 0x1fffff;
        const flags = cpFlags >>> 21;
        if (flags & 128) {
          flushRun();
          continue;
        }
        const ul = (flags & 4) !== 0;
        const strike = (flags & 32) !== 0;
        if (cp <= 32 && !ul && !strike) {
          flushRun();
          continue;
        }

        let fg = (flags & 16)
          ? unpackColor(cells[off + 2], defBg, ansi)
          : unpackColor(cells[off + 1], defFg, ansi);
        if (flags & 1024) fg = defBg;
        const style = flags & 3;
        const isDim = (flags & 8) !== 0;
        const isWide = (flags & 64) !== 0;

        // A fallback font may use different advances even for nominally
        // narrow box glyphs. Only batch exact matches to avoid cumulative drift.
        let batchable = cp >= 33 && cp <= 126;
        if (cp >= 0x2500 && cp <= 0x259f && !isWide) {
          const advances = this._boxAdvances[style];
          const index = cp - 0x2500;
          if (advances[index] === 0) {
            ctx.save();
            ctx.font = this._fonts[style];
            const width = ctx.measureText(String.fromCharCode(cp)).width;
            ctx.restore();
            advances[index] = Math.abs(width - cw) < 0.0001 ? 1 : -1;
          }
          batchable = advances[index] === 1;
        }
        if (!isWide && batchable && this._styleBatchable[style]) {
          if (
            runStart >= 0 &&
            runStart + runText.length === c &&
            runFg === fg &&
            runStyle === style &&
            runDim === isDim &&
            runUl === ul &&
            runStrike === strike
          ) {
            runText += String.fromCharCode(cp);
          } else {
            flushRun();
            runStart = c;
            runText = String.fromCharCode(cp);
            runFg = fg;
            runStyle = style;
            runDim = isDim;
            runUl = ul;
            runStrike = strike;
          }
        } else {
          flushRun();
          const alpha = isDim ? 0.62 : 1;
          if (curAlpha !== alpha) { ctx.globalAlpha = alpha; curAlpha = alpha; }
          if (curFontStyle !== style) { ctx.font = this._fonts[style]; curFontStyle = style; }
          if (curFillStyle !== fg) { ctx.fillStyle = fg; curFillStyle = fg; }
          const x = pad + c * cw;
          if (cp > 32) ctx.fillText(String.fromCodePoint(cp), x, y + ch * 0.52);
          const spanW = isWide ? cw * 2 : cw;
          if (ul) ctx.fillRect(x, y + ch - 2, spanW, 1.2);
          if (strike) ctx.fillRect(x, y + ch * 0.52, spanW, 1.2);
        }
      }
      flushRun();
    }

    if (curAlpha !== 1) ctx.globalAlpha = 1;

    const inViewport = cm.y < this.rows && cm.x < this.cols;
    const cursorVis = inViewport && (cm.copyModeActive || ((cm.modes & MODE_CURSOR_VISIBLE) !== 0 && wasm.viewportOffset(handle) === 0));
    if (cursorVis) {
      const cx = pad + cm.x * cw;
      const cy = pad + cm.y * ch;
      const style = cm.copyModeActive ? 4 : (focused ? (cm.cursorStyle || 1) : 5);
      ctx.fillStyle = cursor || accent;
      ctx.strokeStyle = cursor || accent;
      if (style === 1 || style === 4) {
        ctx.globalAlpha = 0.45;
        ctx.fillRect(cx, cy, cw, ch);
        ctx.globalAlpha = 1;
      } else if (style === 2) {
        ctx.fillRect(cx, cy + ch - 2.5, cw, 2.5);
      } else if (style === 3) {
        ctx.fillRect(cx, cy, 2.2, ch);
      } else {
        ctx.strokeRect(cx + 0.5, cy + 0.5, cw - 1, ch - 1);
      }
    }
    ctx.restore();
    return true;
  }

  finish() {}

  dispose() {
    this.ctx = null;
  }
}
