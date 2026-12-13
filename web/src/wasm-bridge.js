// Direct zero-glue WebAssembly loader & linear-memory bridge for rex_rune_wasm.wasm.
// Enforces fail-closed MAX_IO_BYTES bounds checks and accurate final-chunk EV_SYNC_ACTIVE state.

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const EV_DIRTY = 1 << 0;
export const EV_TITLE = 1 << 1;
export const EV_CWD = 1 << 2;
export const EV_BELL = 1 << 3;
export const EV_OSC_7501 = 1 << 4;
export const EV_OSC_9_4 = 1 << 5;
export const EV_OSC_133 = 1 << 6;
export const EV_MODES = 1 << 7;
export const EV_SYNC_ACTIVE = 1 << 8;
export const EV_OSC_7577 = 1 << 9;

export const MODE_CURSOR_VISIBLE = 1 << 0;
export const MODE_APP_CURSOR = 1 << 1;
export const MODE_ALT_SCREEN = 1 << 2;
export const MODE_BRACKETED_PASTE = 1 << 3;
export const MODE_MOUSE_X10 = 1 << 4;
export const MODE_MOUSE_BUTTON = 1 << 5;
export const MODE_MOUSE_ANY = 1 << 6;
export const MODE_MOUSE_SGR = 1 << 7;
export const MODE_FOCUS_EVENTS = 1 << 8;
export const MODE_SYNC_OUTPUT = 1 << 9;

export const COPY_ACT_NONE = 0;
export const COPY_ACT_MOVED = 1;
export const COPY_ACT_VISUAL = 2;
export const COPY_ACT_YANK = 3;
export const COPY_ACT_SEARCH_FWD = 4;
export const COPY_ACT_SEARCH_BWD = 5;
export const COPY_ACT_SEARCH_NEXT = 6;
export const COPY_ACT_EXITED = 7;
export const MAX_IO_BYTES = 8 * 1024 * 1024;

let cachedModulePromise = null;

/**
 * Instantiates rex_rune_wasm.wasm from a URL, ArrayBuffer, or Uint8Array.
 */
export async function loadRexRuneWasm(source) {
  if (!source && cachedModulePromise) {
    return cachedModulePromise;
  }
  const create = async () => {
    let instance;
    if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
      const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
      ({ instance } = await WebAssembly.instantiate(bytes, {}));
    } else {
      const url = typeof source === "string" ? source : "./rex_rune_wasm.wasm";
      if (typeof WebAssembly.instantiateStreaming === "function") {
        try {
          const resp = await fetch(url, { credentials: "same-origin" });
          if (!resp.ok) throw new Error(`Failed to fetch ${url} (${resp.status})`);
          ({ instance } = await WebAssembly.instantiateStreaming(resp, {}));
        } catch {
          const resp = await fetch(url, { credentials: "same-origin" });
          if (!resp.ok) throw new Error(`Failed to fetch ${url} (${resp.status})`);
          const bytes = await resp.arrayBuffer();
          ({ instance } = await WebAssembly.instantiate(bytes, {}));
        }
      } else {
        const resp = await fetch(url, { credentials: "same-origin" });
        if (!resp.ok) throw new Error(`Failed to fetch ${url} (${resp.status})`);
        const bytes = await resp.arrayBuffer();
        ({ instance } = await WebAssembly.instantiate(bytes, {}));
      }
    }
    return new RexRuneWasm(instance.exports);
  };

  if (!source) {
    cachedModulePromise = create().catch((err) => {
      cachedModulePromise = null;
      throw err;
    });
    return cachedModulePromise;
  }
  return create();
}

export class RexRuneWasm {
  constructor(exports) {
    this.ex = exports;
    this.memory = exports.memory;
    this.maxIoBytes = typeof exports.io_max_bytes === "function"
      ? (exports.io_max_bytes() >>> 0)
      : (8 * 1024 * 1024);
  }

  _allocIo(len) {
    if (len < 0 || len > this.maxIoBytes) {
      throw new RangeError(`WASM I/O length ${len} exceeds max ${this.maxIoBytes} bytes`);
    }
    const ptr = this.ex.io_buf_ptr(len) >>> 0;
    if (!ptr) {
      throw new RangeError(`WASM I/O allocation refused for ${len} bytes`);
    }
    return ptr;
  }

  _writeIoBytes(bytes) {
    const len = bytes.byteLength;
    const ptr = this._allocIo(len);
    new Uint8Array(this.memory.buffer, ptr, len).set(bytes);
    return len;
  }

  _writeIoString(str) {
    const encoded = textEncoder.encode(String(str ?? ""));
    return this._writeIoBytes(encoded);
  }

  _readOutString(len) {
    if (!len) return "";
    const ptr = this.ex.out_buf_ptr() >>> 0;
    return textDecoder.decode(new Uint8Array(this.memory.buffer, ptr, len));
  }

  createTerminal(cols = 80, rows = 24, maxScrollback = 20_000) {
    return this.ex.term_new(cols, rows, maxScrollback) >>> 0;
  }

  freeTerminal(handle) {
    this.ex.term_free(handle);
  }

  resize(handle, cols, rows) {
    this.ex.term_resize(handle, cols, rows);
  }

  reset(handle) {
    this.ex.term_reset(handle);
  }

  clearScrollback(handle) {
    this.ex.term_clear_scrollback(handle);
  }

  /**
   * Feeds raw Uint8Array or string into WASM linear memory (chunked safely <= 4 MiB).
   * Accumulates transient event bits across chunks, while preserving the FINAL chunk's
   * EV_SYNC_ACTIVE state so ending DEC 2026 in a later chunk never stalls rendering!
   */
  feed(handle, input) {
    const bytes = input instanceof Uint8Array ? input : textEncoder.encode(String(input));
    const total = bytes.byteLength;
    if (!total) return 0;
    const MAX_CHUNK = Math.min(4 * 1024 * 1024, this.maxIoBytes);
    let transientMask = 0;
    let lastSyncBit = 0;
    for (let off = 0; off < total; off += MAX_CHUNK) {
      const slice = off === 0 && total <= MAX_CHUNK ? bytes : bytes.subarray(off, Math.min(total, off + MAX_CHUNK));
      const n = this._writeIoBytes(slice);
      const chunkMask = this.ex.term_feed_io(handle, n) >>> 0;
      transientMask |= (chunkMask & ~EV_SYNC_ACTIVE);
      lastSyncBit = chunkMask & EV_SYNC_ACTIVE;
    }
    return (transientMask | lastSyncBit) >>> 0;
  }

  prepareRender(handle) {
    return this.ex.term_prepare_render(handle) >>> 0;
  }

  /** Zero-copy Uint32Array view over WASM linear memory (`cols * rows * 4` u32s). */
  cellsView(handle) {
    const ptr = this.ex.term_cells_ptr(handle) >>> 0;
    const len = this.ex.term_cells_u32_len(handle) >>> 0;
    return new Uint32Array(this.memory.buffer, ptr, len);
  }

  /** Zero-copy Uint32Array view over visible non-ASCII `[cellIdx, cp, styleAndWide]` triples. */
  nonAsciiView(handle) {
    const len = this.ex.term_non_ascii_len(handle) >>> 0;
    if (!len) return null;
    const ptr = this.ex.term_non_ascii_ptr(handle) >>> 0;
    return new Uint32Array(this.memory.buffer, ptr, len);
  }

  setGlyphSlot(handle, cellIdx, slot) {
    this.ex.term_set_glyph_slot(handle, cellIdx, slot);
  }

  cursorAndModes(handle) {
    const xy = this.ex.term_cursor_xy(handle) >>> 0;
    const mp = this.ex.term_modes_packed(handle) >>> 0;
    return {
      x: xy & 0xffff,
      y: (xy >>> 16) & 0xffff,
      modes: mp & 0xffff,
      cursorStyle: (mp >>> 16) & 0xf,
      copyModeActive: ((mp >>> 20) & 1) === 1,
      copyVisualMode: (mp >>> 21) & 0x3,
    };
  }

  scrollLines(handle, delta) {
    this.ex.term_scroll_lines(handle, delta | 0);
  }

  scrollToBottom(handle) {
    this.ex.term_scroll_to_bottom(handle);
  }

  scrollbackLen(handle) {
    return this.ex.term_scrollback_len(handle) >>> 0;
  }

  viewportOffset(handle) {
    return this.ex.term_viewport_offset(handle) >>> 0;
  }

  search(handle, query, caseSensitive = false) {
    const n = this._writeIoString(query);
    return this.ex.term_search_io(handle, n, caseSensitive ? 1 : 0) >>> 0;
  }

  clearSearch(handle) {
    this.ex.term_search_clear(handle);
  }

  searchStep(handle, forward = true) {
    return this.ex.term_search_step(handle, forward ? 1 : 0) | 0;
  }

  searchCurrent(handle) {
    return this.ex.term_search_current(handle) | 0;
  }

  searchTruncated(handle) {
    return typeof this.ex.term_search_truncated === "function"
      ? (this.ex.term_search_truncated(handle) >>> 0) !== 0
      : false;
  }

  jumpPrompt(handle, older = true) {
    return this.ex.term_jump_prompt(handle, older ? 1 : 0) | 0;
  }

  setSelection(handle, r0, c0, r1, c1, mode = 0) {
    this.ex.term_select_set(handle, r0, c0, r1, c1, mode);
  }

  clearSelection(handle) {
    this.ex.term_select_clear(handle);
  }

  selectedText(handle) {
    const n = this.ex.term_selected_text(handle) >>> 0;
    return this._readOutString(n);
  }

  enterCopyMode(handle) {
    this.ex.term_copy_mode_enter(handle);
  }

  exitCopyMode(handle) {
    this.ex.term_copy_mode_exit(handle);
  }

  setCopySearchDir(handle, forward = true) {
    if (typeof this.ex.term_copy_mode_set_search_dir === "function") {
      this.ex.term_copy_mode_set_search_dir(handle, forward ? 1 : 0);
    }
  }

  copyModeKey(handle, key, ctrl = false) {
    const n = this._writeIoString(key);
    return this.ex.term_copy_mode_key_io(handle, n, ctrl ? 1 : 0) >>> 0;
  }

  takeCopyYank(handle) {
    const n = this.ex.term_copy_mode_take_yank(handle) >>> 0;
    return this._readOutString(n);
  }

  drainEvents(handle) {
    const n = this.ex.term_drain_events_json(handle) >>> 0;
    if (!n) return [];
    try {
      return JSON.parse(this._readOutString(n));
    } catch {
      return [];
    }
  }

  hyperlinkAt(handle, row, col) {
    const n = this.ex.term_hyperlink_at(handle, row, col) >>> 0;
    return n ? this._readOutString(n) : null;
  }

  fuzzyScore(needle, haystack) {
    const nb = textEncoder.encode(String(needle ?? ""));
    const hb = textEncoder.encode(String(haystack ?? ""));
    const total = nb.byteLength + hb.byteLength;
    const ptr = this._allocIo(total);
    const view = new Uint8Array(this.memory.buffer, ptr, total);
    view.set(nb, 0);
    view.set(hb, nb.byteLength);
    const score = this.ex.fuzzy_score_io(nb.byteLength, hb.byteLength) | 0;
    return score === -2147483648 ? null : score;
  }
}
