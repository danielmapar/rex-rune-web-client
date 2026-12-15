import { fontSpec } from "./appearance.js";
// Zero-copy WebGL2 Instanced Glyph-Atlas Terminal Renderer.
// - Reads flat 16-byte Rust WASM cells directly from WebAssembly.Memory via Uint32Array
// - Mesa/ANGLE portable GLSL ES 3.00 shaders (no reserved identifiers)
// - Full 2-cell wide CJK/emoji atlas support + zero-FFI direct linear-memory slot stamping
// - Safe mid-frame atlas wrap recovery + HiDPI-scaled decorations + hollow unfocused cursor

import { MODE_CURSOR_VISIBLE } from "./wasm-bridge.js";

const VERT_SRC = `#version 300 es
precision highp float;
precision highp int;

layout(location = 0) in uvec4 aCell;

uniform uvec2 uGrid;        // (cols, rows)
uniform vec2 uViewportPx;   // canvas physical pixel size
uniform vec2 uCellPx;       // (cellW, cellH) in physical pixels
uniform vec2 uOriginPx;     // (padX, padY) in physical pixels
uniform vec2 uAtlasCells;   // (atlasCols, atlasRows)
uniform vec3 uDefaultFg;
uniform vec3 uDefaultBg;
uniform vec3 uCursorColor;
uniform vec3 uSelectionBg;
uniform vec3 uMatchBg;
uniform vec3 uMatchCurBg;
uniform vec3 uPalette[16];
uniform uvec4 uCursor;      // (cx, cy, style, visible)

out vec2 vCellUv;
out vec2 vAtlasUv;
out vec3 vFg;
out vec3 vBg;
flat out uint vFlags;
flat out uint vCursorStyle;
flat out uint vHasGlyph;
flat out uint vUlStyle;

vec3 resolveColor(uint encodedColor, vec3 defCol) {
  uint tag = encodedColor >> 24u;
  if (tag == 0u) return defCol;
  if (tag == 1u) return uPalette[encodedColor & 15u];
  return vec3(
    float((encodedColor >> 16u) & 255u) / 255.0,
    float((encodedColor >> 8u) & 255u) / 255.0,
    float(encodedColor & 255u) / 255.0
  );
}

void main() {
  uint idx = uint(gl_InstanceID);
  uint col = idx % uGrid.x;
  uint row = idx / uGrid.x;

  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vCellUv = corner;

  vec2 posPx = uOriginPx + (vec2(float(col), float(row)) + corner) * uCellPx;
  vec2 ndc = (posPx / uViewportPx) * 2.0 - 1.0;
  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);

  uint cp = aCell.x & 0x1FFFFFu;
  uint flags = aCell.x >> 21u;
  vFlags = flags;

  vec3 fg = resolveColor(aCell.y, uDefaultFg);
  vec3 bg = resolveColor(aCell.z, uDefaultBg);

  bool isDim = (flags & 8u) != 0u;
  bool isInv = (flags & 16u) != 0u;
  bool isSel = (flags & 256u) != 0u;
  bool isMatch = (flags & 512u) != 0u;
  bool isMatchCur = (flags & 1024u) != 0u;
  bool isWideTrail = (flags & 128u) != 0u;

  if (isDim) {
    fg = mix(bg, fg, 0.62);
  }
  if (isInv) {
    vec3 tmp = fg;
    fg = bg;
    bg = tmp;
  }
  if (isMatch) {
    bg = mix(bg, uMatchBg, 0.55);
  }
  if (isMatchCur) {
    bg = uMatchCurBg;
    fg = uDefaultBg;
  }
  if (isSel) {
    bg = uSelectionBg;
  }

  // Cursor styles: 1=block, 2=underline, 3=bar, 4=copy-mode block, 5=unfocused hollow box
  vCursorStyle = 0u;
  if (uCursor.w != 0u && col == uCursor.x && row == uCursor.y) {
    vCursorStyle = uCursor.z;
    if (vCursorStyle == 1u || vCursorStyle == 4u) {
      bg = uCursorColor;
      fg = uDefaultBg;
    }
  }

  vFg = fg;
  vBg = bg;

  vUlStyle = (aCell.w >> 28u) & 7u;
  uint styleBits = flags & 3u;
  uint slot = 0u;
  bool drawable = false;
  if (isWideTrail) {
    uint dyn = aCell.w & 0xFFFFu;
    if (dyn > 0u) {
      slot = dyn;
      drawable = true;
    }
  } else if (cp >= 33u && cp <= 126u) {
    slot = (cp - 32u) + styleBits * 96u;
    drawable = true;
  } else if (cp >= 128u) {
    uint dyn = aCell.w & 0xFFFFu;
    if (dyn > 0u) {
      slot = dyn;
      drawable = true;
    }
  }

  vHasGlyph = drawable ? 1u : 0u;
  uint aCols = uint(uAtlasCells.x);
  float ax = float(slot % aCols);
  float ay = float(slot / aCols);
  vAtlasUv = (vec2(ax, ay) + corner) / uAtlasCells;
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

uniform sampler2D uAtlas;
uniform vec3 uCursorColor;
uniform vec2 uCellPx;
uniform float uDpr;
uniform uint uGlyphOnly;

in vec2 vCellUv;
in vec2 vAtlasUv;
in vec3 vFg;
in vec3 vBg;
flat in uint vFlags;
flat in uint vCursorStyle;
flat in uint vHasGlyph;
flat in uint vUlStyle;

out vec4 outColor;

void main() {
  if (uGlyphOnly != 0u) {
    if (vHasGlyph == 0u) discard;
    float alpha = texture(uAtlas, vAtlasUv).a;
    if (alpha <= 0.004) discard;
    outColor = vec4(vFg, alpha);
    return;
  }
  vec3 col = vBg;

  if (vHasGlyph != 0u) {
    float alpha = texture(uAtlas, vAtlasUv).a;
    col = mix(col, vFg, alpha);
  }

  float stroke = max(1.0, uDpr);

  // Underline (bit 2) with SGR 4:1..4:5 styles (single, double, curly, dotted, dashed)
  if ((vFlags & 4u) != 0u) {
    float xPx = vCellUv.x * uCellPx.x;
    float yPx = vCellUv.y * uCellPx.y;
    float baseY = uCellPx.y - 1.5 * stroke;
    bool drawUl = false;
    if (vUlStyle == 2u) {
      // Double underline
      drawUl = abs(yPx - (uCellPx.y - 0.8 * stroke)) <= 0.55 * stroke
        || abs(yPx - (uCellPx.y - 2.6 * stroke)) <= 0.55 * stroke;
    } else if (vUlStyle == 3u) {
      // Curly (undercurl) wave
      float wave = sin(vCellUv.x * 6.2831853 * 1.5) * (0.85 * stroke);
      drawUl = abs(yPx - (baseY + wave)) <= 0.65 * stroke;
    } else if (vUlStyle == 4u) {
      // Dotted
      drawUl = abs(yPx - baseY) <= 0.65 * stroke && mod(floor(xPx / stroke), 2.0) < 1.0;
    } else if (vUlStyle == 5u) {
      // Dashed
      drawUl = abs(yPx - baseY) <= 0.65 * stroke && mod(floor(xPx / (2.0 * stroke)), 2.0) < 1.0;
    } else {
      // Single underline (default)
      drawUl = yPx >= uCellPx.y - 2.0 * stroke && yPx <= uCellPx.y - 0.5 * stroke;
    }
    if (drawUl) {
      col = vFg;
    }
  }

  // Strikethrough (bit 5)
  if ((vFlags & 32u) != 0u) {
    float yPx = vCellUv.y * uCellPx.y;
    float mid = uCellPx.y * 0.52;
    if (abs(yPx - mid) <= 0.65 * stroke) {
      col = vFg;
    }
  }

  // Underline, vertical bar, or unfocused hollow-box cursor
  if (vCursorStyle == 2u) {
    float yPx = vCellUv.y * uCellPx.y;
    if (yPx >= uCellPx.y - 2.0 * stroke) col = uCursorColor;
  } else if (vCursorStyle == 3u) {
    float xPx = vCellUv.x * uCellPx.x;
    if (xPx <= 2.0 * stroke) col = uCursorColor;
  } else if (vCursorStyle == 5u) {
    float xPx = vCellUv.x * uCellPx.x;
    float yPx = vCellUv.y * uCellPx.y;
    if (xPx <= stroke || xPx >= uCellPx.x - stroke || yPx <= stroke || yPx >= uCellPx.y - stroke) {
      col = uCursorColor;
    }
  }

  outColor = vec4(col, 1.0);
}
`;

function hexToRgb01(hex) {
  const n = typeof hex === "number" ? hex : parseInt(String(hex).replace("#", ""), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || "shader compile error";
    gl.deleteShader(sh);
    throw new Error(log);
  }
  return sh;
}

export class WebGL2TerminalRenderer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      desynchronized: true,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
    });
    if (!this.gl) {
      throw new Error("WebGL2 unavailable");
    }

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
    this.vboCapacityBytes = 0;
    this._needsRepaint = true;

    this._glyphCanvas = document.createElement("canvas");
    this._glyphCtx = this._glyphCanvas.getContext("2d", { willReadFrequently: false });
    this._wideCanvas = document.createElement("canvas");
    this._wideCtx = this._wideCanvas.getContext("2d", { willReadFrequently: false });
    this._dynMap = new Map();
    this._nextDynSlot = 384;
    this._maxSlots = 384;
    // Start at min(2048, MAX_TEXTURE_SIZE) and auto-grow up to min(4096, MAX_TEXTURE_SIZE) on overflow,
    // strictly honoring physical GPU texture bounds so texImage2D NEVER exceeds MAX_TEXTURE_SIZE (R4-P1-04)!
    const maxTex = Number(this.gl.getParameter?.(this.gl.MAX_TEXTURE_SIZE)) || 2048;
    this._maxAtlasDim = Math.min(4096, Math.max(512, maxTex));
    this._atlasDim = Math.min(2048, this._maxAtlasDim);

    this._initGL();
    this.setTheme(opts.theme || DEFAULT_THEME);
    this._rebuildMetricsAndAtlas();
  }

  _initGL() {
    const gl = this.gl;
    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(prog) || "WebGL2 link failed");
    }
    this.program = prog;
    gl.useProgram(prog);

    this.u = {
      grid: gl.getUniformLocation(prog, "uGrid"),
      viewportPx: gl.getUniformLocation(prog, "uViewportPx"),
      cellPx: gl.getUniformLocation(prog, "uCellPx"),
      originPx: gl.getUniformLocation(prog, "uOriginPx"),
      atlasCells: gl.getUniformLocation(prog, "uAtlasCells"),
      dpr: gl.getUniformLocation(prog, "uDpr"),
      defaultFg: gl.getUniformLocation(prog, "uDefaultFg"),
      defaultBg: gl.getUniformLocation(prog, "uDefaultBg"),
      cursorColor: gl.getUniformLocation(prog, "uCursorColor"),
      selectionBg: gl.getUniformLocation(prog, "uSelectionBg"),
      matchBg: gl.getUniformLocation(prog, "uMatchBg"),
      matchCurBg: gl.getUniformLocation(prog, "uMatchCurBg"),
      palette: gl.getUniformLocation(prog, "uPalette"),
      cursor: gl.getUniformLocation(prog, "uCursor"),
      atlas: gl.getUniformLocation(prog, "uAtlas"),
      glyphOnly: gl.getUniformLocation(prog, "uGlyphOnly"),
    };

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    this.cellVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cellVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribIPointer(0, 4, gl.UNSIGNED_INT, 16, 0);
    gl.vertexAttribDivisor(0, 1);
    gl.bindVertexArray(null);

    this.atlasTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.uniform1i(this.u.atlas, 0);
    gl.uniform1ui(this.u.glyphOnly, 0);
  }

  /** Only rebuilds the GPU glyph atlas when font metrics actually change (never on sidebar/mute toggles!). */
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
      this._uploadOrigin();
    }
    this._needsRepaint = true;
    return true;
  }

  setTheme(theme) {
    this.theme = theme;
    const gl = this.gl;
    gl.useProgram(this.program);
    const bg = hexToRgb01(theme.bg);
    gl.uniform3fv(this.u.defaultFg, hexToRgb01(theme.fg));
    gl.uniform3fv(this.u.defaultBg, bg);
    gl.uniform3fv(this.u.cursorColor, hexToRgb01(theme.cursor || theme.accent));
    gl.uniform3fv(this.u.selectionBg, hexToRgb01(theme.selectionBg || "#264F78"));
    gl.uniform3fv(this.u.matchBg, hexToRgb01(theme.warning || "#E3B341"));
    gl.uniform3fv(this.u.matchCurBg, hexToRgb01(theme.accent || "#58A6FF"));

    const pal = new Float32Array(16 * 3);
    const ansi = theme.ansi || DEFAULT_THEME.ansi;
    for (let i = 0; i < 16; i++) {
      const [r, g, b] = hexToRgb01(ansi[i]);
      pal[i * 3] = r;
      pal[i * 3 + 1] = g;
      pal[i * 3 + 2] = b;
    }
    gl.uniform3fv(this.u.palette, pal);
    gl.clearColor(bg[0], bg[1], bg[2], 1.0);
    this._needsRepaint = true;
  }

  invalidate() {
    this._needsRepaint = true;
  }

  _fontSpec(styleBits) {
    return fontSpec(this, styleBits, this.dpr);
  }

  _rebuildMetricsAndAtlas() {
    this.dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
    const ctx = this._glyphCtx;
    ctx.font = this._fontSpec(0);
    const m = ctx.measureText("MMMMMMMMMM");
    const cellW = Math.max(6, Math.ceil(m.width / 10));
    const cellH = Math.max(10, Math.ceil(this.fontSize * this.lineHeight * this.dpr));
    this.cellPxW = cellW;
    this.cellPxH = cellH;
    this.cellCssW = cellW / this.dpr;
    this.cellCssH = cellH / this.dpr;

    // Enforce physical MAX_TEXTURE_SIZE strictly BEFORE allocation (never force 32 rows over GPU limits!).
    // Require at least 386 slots (384 reserved ASCII + 2 dynamic slots for wide glyphs).
    let dim = Math.min(this._atlasDim, this._maxAtlasDim);
    let atlasCols = Math.floor(dim / cellW);
    let atlasRows = Math.floor(dim / cellH);
    if ((atlasCols < 2 || atlasRows < 1 || atlasCols * atlasRows < 386) && dim < this._maxAtlasDim) {
      dim = this._maxAtlasDim;
      this._atlasDim = dim;
      atlasCols = Math.floor(dim / cellW);
      atlasRows = Math.floor(dim / cellH);
    }
    if (atlasCols < 2 || atlasRows < 1 || atlasCols * atlasRows < 386) {
      throw new Error(
        `WebGL2 atlas (${cellW}x${cellH}px cell at ${this.dpr}x DPR) cannot fit 386 slots inside MAX_TEXTURE_SIZE=${this._maxAtlasDim}`,
      );
    }
    this.atlasCols = atlasCols;
    this.atlasRows = atlasRows;
    this.atlasW = atlasCols * cellW;
    this.atlasH = atlasRows * cellH;
    // Full 16-bit slot index holds up to 65,534 slots in GPU linear cell memory.
    this._maxSlots = Math.min(65534, atlasCols * atlasRows);
    this._dynMap.clear();
    this._nextDynSlot = 384;

    const batch = document.createElement("canvas");
    batch.width = this.atlasW;
    batch.height = this.atlasH;
    const bctx = batch.getContext("2d");
    bctx.clearRect(0, 0, this.atlasW, this.atlasH);
    bctx.fillStyle = "#ffffff";
    bctx.textBaseline = "middle";
    bctx.textAlign = "left";

    // Clip every tile so italic/serif glyphs never bleed into neighbor slots.
    for (let style = 0; style < 4; style++) {
      bctx.font = this._fontSpec(style);
      for (let cp = 33; cp <= 126; cp++) {
        const slot = (cp - 32) + style * 96;
        const ax = (slot % atlasCols) * cellW;
        const ay = Math.floor(slot / atlasCols) * cellH;
        bctx.save();
        bctx.beginPath();
        bctx.rect(ax, ay, cellW, cellH);
        bctx.clip();
        bctx.fillText(String.fromCharCode(cp), ax, ay + cellH * 0.52);
        bctx.restore();
      }
    }

    this._glyphCanvas.width = cellW;
    this._glyphCanvas.height = cellH;
    this._wideCanvas.width = cellW * 2;
    this._wideCanvas.height = cellH;

    const gl = this.gl;
    // Clear any stale GL error before checking atlas texture allocation.
    if (typeof gl.getError === "function") gl.getError();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, batch);
    if (typeof gl.getError === "function") {
      const glErr = gl.getError();
      if (glErr && glErr !== gl.NO_ERROR) {
        throw new Error(`WebGL2 atlas texImage2D failed (GL error 0x${glErr.toString(16)})`);
      }
    }
    gl.useProgram(this.program);
    gl.uniform2f(this.u.cellPx, cellW, cellH);
    gl.uniform2f(this.u.atlasCells, atlasCols, atlasRows);
    gl.uniform1f(this.u.dpr, this.dpr);
    this._uploadOrigin();
    this._needsRepaint = true;
  }

  /**
   * Allocates 1 slot (narrow) or 2 contiguous same-row slots (wide CJK/emoji).
   * Returns `{ slot, wrapped, overflowed }`.
   */
  _ensureDynamicGlyph(cp, styleAndWide, allowWrap = true) {
    const wide = (styleAndWide & 4) !== 0;
    const styleBits = styleAndWide & 3;
    const key = ((cp << 3) | (styleAndWide & 7)) >>> 0;
    const existing = this._dynMap.get(key);
    if (existing !== undefined) return { slot: existing, wrapped: false, overflowed: false };

    let wrapped = false;
    let next = this._nextDynSlot;
    if (wide && (next % this.atlasCols) === this.atlasCols - 1) {
      next += 1; // Keep both halves of wide glyph on the same atlas row!
    }
    const needed = wide ? 2 : 1;
    if (next + needed > this._maxSlots) {
      if (!allowWrap) {
        // Never overwrite earlier slots already stamped during the same frame!
        return { slot: 0, wrapped: false, overflowed: true };
      }
      this._dynMap.clear();
      this._nextDynSlot = 384;
      next = 384;
      // Re-apply row-end guard after wrap so wide glyphs NEVER straddle atlas row boundary!
      if (wide && (next % this.atlasCols) === this.atlasCols - 1) {
        next += 1;
      }
      wrapped = true;
    }

    const slot = next;
    this._nextDynSlot = next + needed;
    this._dynMap.set(key, slot);

    const w = wide ? this.cellPxW * 2 : this.cellPxW;
    const c = wide ? this._wideCanvas : this._glyphCanvas;
    const ctx = wide ? this._wideCtx : this._glyphCtx;
    ctx.clearRect(0, 0, w, this.cellPxH);
    ctx.fillStyle = "#ffffff";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.font = this._fontSpec(styleBits);
    ctx.fillText(String.fromCodePoint(cp), 0, this.cellPxH * 0.52);

    const ax = (slot % this.atlasCols) * this.cellPxW;
    const ay = Math.floor(slot / this.atlasCols) * this.cellPxH;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, ax, ay, gl.RGBA, gl.UNSIGNED_BYTE, c);
    return { slot, wrapped, overflowed: false };
  }

  _uploadOrigin() {
    if (!this.gl || !this.program) return;
    const gl = this.gl;
    gl.useProgram(this.program);
    gl.uniform2f(
      this.u.originPx,
      Math.round((this.paddingPx - this.panX) * this.dpr),
      Math.round((this.paddingPx - this.panY) * this.dpr),
    );
  }

  /** Refreshes DPR metrics & glyph atlas if devicePixelRatio changed since last render. */
  syncDpr() {
    const nextDpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
    if (Math.abs(nextDpr - this.dpr) > 0.01) {
      this._rebuildMetricsAndAtlas();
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

  /** Updates the GPU-side pan offset in CSS pixels with zero buffer or texture reallocation. */
  setPanOffset(panX, panY) {
    const nx = Math.max(0, Number(panX) || 0);
    const ny = Math.max(0, Number(panY) || 0);
    if (Math.abs(nx - this.panX) < 0.25 && Math.abs(ny - this.panY) < 0.25) return false;
    this.panX = nx;
    this.panY = ny;
    this._uploadOrigin();
    this._needsRepaint = true;
    return true;
  }

  /** Refreshes DPR metrics FIRST, then computes core-bounded cols/rows and resizes backing store. */
  fitToContainer(cssWidth, cssHeight) {
    const dprChanged = this.syncDpr();
    this.setPanOffset(0, 0);
    const pad = this.paddingPx;
    const availW = Math.max(32, cssWidth - pad * 2);
    const availH = Math.max(24, cssHeight - pad * 2);
    const cols = Math.max(4, Math.min(1000, Math.floor(availW / this.cellCssW)));
    const rows = Math.max(2, Math.min(500, Math.floor(availH / this.cellCssH)));
    const repaint = dprChanged || this._needsRepaint || this.cols !== cols || this.rows !== rows ||
      this.canvas.width !== Math.round(cssWidth * this.dpr) || this.canvas.height !== Math.round(cssHeight * this.dpr);
    if (repaint) this.resizeCanvas(cssWidth, cssHeight, cols, rows);
    return { cols, rows, repaint };
  }

  resizeCanvas(cssWidth, cssHeight, cols, rows) {
    this.syncDpr();
    this.cols = Math.max(1, Math.min(1000, cols));
    this.rows = Math.max(1, Math.min(500, rows));
    const physW = Math.max(1, Math.round(cssWidth * this.dpr));
    const physH = Math.max(1, Math.round(cssHeight * this.dpr));
    if (this.canvas.width !== physW || this.canvas.height !== physH) {
      this.canvas.width = physW;
      this.canvas.height = physH;
      this._needsRepaint = true;
    }
    const gl = this.gl;
    gl.viewport(0, 0, physW, physH);
    gl.useProgram(this.program);
    gl.uniform2f(this.u.viewportPx, physW, physH);
    gl.uniform2ui(this.u.grid, this.cols, this.rows);
    gl.uniform2f(
      this.u.originPx,
      Math.round((this.paddingPx - this.panX) * this.dpr),
      Math.round((this.paddingPx - this.panY) * this.dpr),
    );
    gl.uniform1f(this.u.dpr, this.dpr);
    this._needsRepaint = true;
  }

  pointToCell(offsetX, offsetY) {
    const col = Math.max(0, Math.min(this.cols - 1, Math.floor((offsetX + this.panX - this.paddingPx) / this.cellCssW)));
    const row = Math.max(0, Math.min(this.rows - 1, Math.floor((offsetY + this.panY - this.paddingPx) / this.cellCssH)));
    return { row, col };
  }

  /** Renders the WASM terminal handle in ONE zero-copy WebGL2 instanced draw call. */
  render(wasm, handle, { focused = true, force = false, cursorOff = false, shape = 0, prepared = false } = {}) {
    const updated = prepared || wasm.prepareRender(handle);
    if (!updated && !force && !this._needsRepaint) return false;
    this._needsRepaint = false;

    const cells = wasm.cellsView(handle);
    const totalCells = this.cols * this.rows;
    const instanceCount = Math.min(totalCells, cells.length >>> 2);

    // Resolve visible non-ASCII cells and stamp 16-bit slots DIRECTLY into WASM linear memory (0 FFI calls!).
    // If atlas wraps mid-frame, restart once; if a single frame overflows even after wrap:
    //  1) auto-grow atlas up to min(4096, MAX_TEXTURE_SIZE) and retry once;
    //  2) render any remaining overflowed glyphs in batched overlay passes (0 dropped glyphs at any DPR!).
    const nonAscii = wasm.nonAsciiView(handle);
    let overflowItems = null;
    if (nonAscii && nonAscii.length) {
      const packPrimary = () => {
        let overflow = null;
        for (let pass = 0; pass < 2; pass++) {
          let didWrap = false;
          overflow = null;
          const allowWrap = pass === 0;
          for (let i = 0; i < nonAscii.length; i += 3) {
            const cellIdx = nonAscii[i];
            const cp = nonAscii[i + 1];
            const styleAndWide = nonAscii[i + 2];
            const { slot, wrapped, overflowed } = this._ensureDynamicGlyph(cp, styleAndWide, allowWrap);
            if (wrapped) {
              didWrap = true;
              break;
            }
            if (overflowed) {
              if (!overflow) overflow = [];
              overflow.push(cellIdx, cp, styleAndWide);
            }
            const auxIdx = (cellIdx << 2) + 3;
            if (auxIdx < cells.length) {
              cells[auxIdx] = (cells[auxIdx] & 0xffff0000) | (slot & 0xffff);
            }
            if ((styleAndWide & 4) !== 0 && cellIdx + 1 < instanceCount) {
              const trailAux = ((cellIdx + 1) << 2) + 3;
              if (trailAux < cells.length) {
                const trailSlot = slot > 0 ? slot + 1 : 0;
                cells[trailAux] = (cells[trailAux] & 0xffff0000) | (trailSlot & 0xffff);
              }
            }
          }
          if (!didWrap) break;
        }
        return overflow;
      };

      overflowItems = packPrimary();
      if (overflowItems && overflowItems.length && this._atlasDim < this._maxAtlasDim) {
        this._atlasDim = this._maxAtlasDim;
        this._rebuildMetricsAndAtlas();
        overflowItems = packPrimary();
      }
    }

    const cm = wasm.cursorAndModes(handle);
    const inViewport = cm.y < this.rows && cm.x < this.cols;
    const cursorVis = !cursorOff && inViewport && (cm.copyModeActive || ((cm.modes & MODE_CURSOR_VISIBLE) !== 0 && wasm.viewportOffset(handle) === 0));
    // Unfocused terminal uses hollow outline box (style 5) matching Rex Rune!
    const cursorStyle = cm.copyModeActive ? 4 : (focused ? (shape || cm.cursorStyle || 1) : 5);

    const gl = this.gl;
    gl.useProgram(this.program);
    gl.uniform1ui(this.u.glyphOnly, 0);
    gl.uniform2ui(this.u.grid, this.cols, this.rows);
    gl.uniform4ui(this.u.cursor, cm.x, cm.y, cursorStyle, cursorVis ? 1 : 0);

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cellVbo);
    if (cells.byteLength > this.vboCapacityBytes) {
      this.vboCapacityBytes = cells.byteLength;
      gl.bufferData(gl.ARRAY_BUFFER, cells, gl.STREAM_DRAW);
    } else {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, cells);
    }

    gl.clear(gl.COLOR_BUFFER_BIT);
    if (instanceCount > 0) {
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instanceCount);
    }

    // Multi-pass overflow fallback: renders every remaining distinct glyph on extreme DPR/texture limits!
    if (overflowItems && overflowItems.length && instanceCount > 0) {
      const batchCells = new Uint32Array(cells.length);
      let remaining = overflowItems;
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.uniform1ui(this.u.glyphOnly, 1);

      while (remaining.length) {
        this._dynMap.clear();
        this._nextDynSlot = 384;
        batchCells.set(cells);
        for (let ci = 0; ci < instanceCount; ci++) {
          const o = ci << 2;
          batchCells[o] = (batchCells[o] & 0xffe00000) | 32;
          batchCells[o + 3] = batchCells[o + 3] & 0xffff0000;
        }
        const nextRemaining = [];
        let packed = 0;
        for (let i = 0; i < remaining.length; i += 3) {
          const cellIdx = remaining[i];
          const cp = remaining[i + 1];
          const styleAndWide = remaining[i + 2];
          const { slot, overflowed } = this._ensureDynamicGlyph(cp, styleAndWide, false);
          if (overflowed || slot === 0) {
            nextRemaining.push(cellIdx, cp, styleAndWide);
            continue;
          }
          packed++;
          const o = cellIdx << 2;
          if (o + 3 < batchCells.length) {
            batchCells[o] = cells[o];
            batchCells[o + 3] = (cells[o + 3] & 0xffff0000) | (slot & 0xffff);
          }
          if ((styleAndWide & 4) !== 0 && cellIdx + 1 < instanceCount) {
            const to = (cellIdx + 1) << 2;
            if (to + 3 < batchCells.length) {
              batchCells[to] = cells[to];
              batchCells[to + 3] = (cells[to + 3] & 0xffff0000) | ((slot + 1) & 0xffff);
            }
          }
        }
        if (!packed) break;
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, batchCells);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instanceCount);
        remaining = nextRemaining;
      }

      gl.disable(gl.BLEND);
      gl.uniform1ui(this.u.glyphOnly, 0);
      this._dynMap.clear();
      this._nextDynSlot = 384;
    }
    gl.bindVertexArray(null);
    return true;
  }

  finish() {
    this.gl?.finish();
  }

  /** Forces true GPU raster completion via 1x1 readback (used only by benchmark harness). */
  syncPixel() {
    if (!this.gl) return;
    if (!this._syncBuf) this._syncBuf = new Uint8Array(4);
    this.gl.readPixels(0, 0, 1, 1, this.gl.RGBA, this.gl.UNSIGNED_BYTE, this._syncBuf);
  }

  dispose() {
    const gl = this.gl;
    if (!gl) return;
    if (this.cellVbo) gl.deleteBuffer(this.cellVbo);
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.atlasTex) gl.deleteTexture(this.atlasTex);
    if (this.program) gl.deleteProgram(this.program);
    try {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {}
    this.gl = null;
  }
}

export const DEFAULT_THEME = {
  id: "midnight",
  name: "Midnight",
  dark: true,
  bg: "#0D1117",
  surface: "#131820",
  elevated: "#1A212C",
  border: "#263040",
  fg: "#E6EDF3",
  muted: "#8B949E",
  accent: "#58A6FF",
  warning: "#E3B341",
  danger: "#F85149",
  success: "#3FB950",
  cursor: "#58A6FF",
  selectionBg: "#264F78",
  ansi: [
    "#484F58", "#FF7B72", "#3FB950", "#D29922", "#58A6FF", "#BC8CFF", "#39C5CF", "#B1BAC4",
    "#6E7681", "#FFA198", "#56D364", "#E3B341", "#79C0FF", "#D2A8FF", "#56D4DD", "#F0F6FC",
  ],
};
