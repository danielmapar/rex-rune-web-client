# Rex Rune Web Client

An ultra-fast, decoupled browser client for [Superlogical Rex](https://www.superlogical.com/rex/) (API Revision 31 / Rex 1.0.1) built with **Rust WebAssembly (`wasm32-unknown-unknown` + `simd128`)** and a **Zero-Copy WebGL2 Instanced Glyph-Atlas Renderer** (with a 2-pass run-batched Canvas2D fallback), delivering 1:1 workflow parity with **Rex Rune 0.19.0**.

## Architecture

- **`crates/rex-rune-core` (`#![forbid(unsafe_code)]`, zero external crates)**:
  - High-throughput VT500/XTerm/SGR/TrueColor parser (semicolon & ITU T.416 colon forms, SGR `4:1..4:5` underline styles, safe consumption of SGR 58/59 without corrupting pen state, DEC `?1048`/`?1049`/`?2026`, `OSC 0/2/7/8/9;4/10/11/133/7501/7577`, `OSC 52` blocked for security).
  - Circular scrollback ring buffer (up to 100,000 lines per pane, strictly bounded by a 16M-cell / `256 MiB` grid memory budget — distinct from bounded WASM linear memory overhead such as `Row` headers and the reusable `<= 8 MiB` I/O bridge buffer — enforced by paragraph-aware backward pre-trimming plus two-phase compact intermediate reflow resize that preserves 100% of retained history across any mixed-content widening with zero premature eviction and restores configured scrollback allowance when geometry permits), explicit early-wrap wide-character padding tracking (`Row::early_wrap_pad`) preserved across unrelated edits, pending-wrap preservation across primary & alternate-screen resize, reflow-remapped OSC 133 prompt marks (including marks originating on wrapped continuation rows placed on exact destination rows), O(1) sparse monotonic `u32` OSC 8 hyperlinks (`Row::links` optional `4 B/cell` only on rows containing links, deduplicated `Rc<str>`, separately bounded to `<= 2 MiB` URI bytes / `2 KiB` per URI, zero scrollback scanning, zero ID reuse), and wide CJK/emoji boundary invariants across `feed`/`ICH`/`DCH`/`ECH`/`EL`/`ED`.
  - Deterministic `GHOSTSNP` v1 binary snapshot framing with full `(type || len || payload)` Castagnoli CRC-32C verification (tested against official RFC 3720 Appendix B.4 vectors; zero checksums rejected and parser reset on checksum failure) + nonce-authenticated `ESC _ rex1;<nonce>;<json> ESC \` APC demuxer.
  - Boyer-Moore-Horspool scrollback search engine with linear-time O(N) KMP streaming wrapped-paragraph scanning (precomputing the KMP LPS table once per search across all wrapped paragraphs), exact cross-row wrapped highlighting (excluding early-wrap padding), and full Vim Copy Mode state machine (`hjkl`, `w/b/e`, `v/V/Ctrl+V`, numeric counts like `2yy`, `/` & `?` search handoff, `y` yank, zero PTY leaks).
- **`crates/rex-rune-wasm` (zero `unsafe { ... }` blocks, zero `wasm-bindgen` glue)**:
  - Compiles in `~1s` to a **50.6 KiB gzipped** (`128.7 KiB` / `131,817` bytes raw) WebAssembly module.
  - Fail-closed `8 MiB` I/O buffer bounds on every exported entry point and flat `#[repr(C)]` 16-byte `Cell` linear memory streamed directly to WebGL2 (`Uint32Array` view over `wasm.memory.buffer` → `gl.bufferSubData` → `gl.drawArraysInstanced`, full 16-bit atlas slots starting at `min(2048, MAX_TEXTURE_SIZE)` with strict physical `MAX_TEXTURE_SIZE` bounds enforcement, on-demand growth up to `4096×4096`, multi-pass overflow batching so visible glyphs are never dropped at `1×`/`2×`/`3×` DPR, and deliberate Canvas2D fallback if GPU texture limits cannot hold the atlas or on context loss).
- **`web/src/` (Zero-framework ESM, zero external CDN dependencies)**:
  - Canonical Rex 1.0.1 API Revision 31 schema adapters (`rex-schema.js`) and pluggable transports (`GatewayRexTransport` requiring explicit endpoints with direct Rex + gateway `rex.event` unwrapping for real `block_event` / `session_event` frames, `MockRexTransport` with rev-31 validation, or custom adapter).
  - Complete Rex Rune 0.19.0 UX: single working toolbar, right-click menus on tabs/sessions/panes, inline tab renaming, recursive splits + pointer drag-resize + draggable/resizable/minimizable floating panes (with `session.move_block` docking for server-managed floats), fuzzy Command Palette (`Ctrl+Shift+P`), Session Switcher (`Ctrl+K`), Undo Close (`Ctrl+Shift+U`), Scrollback Search (`Ctrl+Shift+F`), Vim Copy Mode (`Ctrl+Shift+X`), OSC 133 prompt jumping, Activity Center (`By state` / `Sessions`, startup `program_status` sync, multi-record OSC 7501 & `program_status_removed` `{ ids }`, and Rex string `progress_report` states), Listening Ports (joining top-level `processes[]` by `pid` + partial/unsupported/truncated notices), Program Resume (with `Untrusted` badges for non-`trusted === true` records & POSIX-quoted commands), Remote Directory Picker (`file://` `pwd` decoding & unsafe-name blocking), 18 WCAG-AA audited Rex Rune themes (Midnight default) + Ghostty theme import, strict zero-`'unsafe-inline'` CSP standalone harness, and accessible Settings (`Ctrl+,`).

## Empirical Browser Benchmarks (Headless Chromium 156 · ANGLE SwiftShader)

Reproducible via `npm run bench` (see [`benchmarks/results.json`](benchmarks/results.json)). Every engine runs in **one fresh Chromium `BrowserContext` per trial** (warmup + strict **3-trial median**, failing fast on any non-finite value, error, or inconsistent match count) under **Headless Chromium ANGLE SwiftShader software WebGL2**:

| Engine | Gzipped Bundle | B1: 10 MiB ANSI Parse / Render+rAF | B2: 120×40 TUI Frame p99 *(p50)* † | B5: 120×40 Unicode/CJK Frame p99 † | B3: 50k-Line Search (matches) | B4: 4-Pane 100 Bursts (end-barrier) |
|---|---:|---:|---:|---:|---:|---:|
| **`rex-rune-wasm` (Rust WASM + WebGL2)** | **61.5 KiB** *(143.6 KiB full UI)* | **68.8 ms** (`145.6 MiB/s`) / **69.7 ms** (`143.8 MiB/s` · `150.7 MB/s`) | **0.2 ms** *(0.0 ms)* *(49.7 ms 1px SwiftShader readback)* | **1.0 ms** *(p50 0.2 ms)* | **9.9 ms** (250/250) | **391.2 ms** (`0.1 ms` burst p99) |
| **`rex-rune-wasm` (Rust WASM + Canvas2D)** | **64.8 KiB** *(fallback dep set)* | **60.6 ms** (`165.3 MiB/s`) / **64.4 ms** (`155.6 MiB/s` · `163.1 MB/s`) | **1.5 ms** *(0.5 ms)* | **72.0 ms** *(p50 1.2 ms)* | **5.6 ms** (250/250) | **33.7 ms** (`0.1 ms` burst p99) |
| `@xterm/xterm@6.0` (DOM baseline) | 101.2 KiB *(engine + search + CSS)* | 288.3 ms (`34.8 MiB/s`) / 294.1 ms (`34.1 MiB/s` · `35.7 MB/s`) | 6.2 ms *(4.3 ms)* | 14.2 ms *(p50 4.4 ms)* | 97.0 ms (250/250) | 35.6 ms (`0.1 ms` burst p99) |
| `@xterm/xterm@6.0` + `@xterm/addon-webgl` | 136.2 KiB *(engine + webgl + search + CSS)* | 1262.7 ms (`7.9 MiB/s`) / 1263.3 ms (`7.9 MiB/s` · `8.3 MB/s`) | 20.5 ms *(4.3 ms)* | 7.3 ms *(p50 4.3 ms)* | 101.3 ms (250/250) | 66.2 ms (`0.1 ms` burst p99) |
| `ghostty-web@0.4` (`libghostty-vt` WASM + Canvas2D) | 188.1 KiB *(JS w/ embedded WASM)* | 148.4 ms (`67.5 MiB/s`) / 161.1 ms (`62.2 MiB/s` · `65.2 MB/s`) | 0.2 ms *(0.1 ms)* | 0.2 ms *(p50 0.1 ms)* | 11.2 ms *(3/250)* | 20.6 ms (`0.2 ms` burst p99) |
| `restty@0.3` (`libghostty-vt` WASM + WebGPU/WebGL2) | 839.9 KiB *(imported xterm.js + 4 chunks)* | *N/A (`0.3 ms` async queue only)* | *N/A* | *N/A* | *N/A* | *N/A* |

> **Benchmark methodology & honesty notes:**
> - **Software GPU disclosure:** Headless Chromium runs WebGL2 on CPU via ANGLE SwiftShader (no hardware GPU is measured in this table). In B2, `rex-rune-wasm` WebGL2 also measures 1×1 `gl.readPixels` full software rasterization separately (`49.7 ms` p50 covering feed + render + SwiftShader readback).
> - **† Per-engine B2/B5 API boundary disclosure:** B1 (`render + rAF`) and B4 (tight-loop 100-burst queueing followed by completion + `rAF`) use symmetric end-to-end barriers across engines. By contrast, B2 and B5 measure each engine's native per-frame API: `rex-rune-wasm` explicitly invokes `wasm.feed` + `renderer.render`, `@xterm/xterm` awaits `term.write(frame, cb)` (which includes its internal async write-batching timer, ~4 ms floor per awaited write), and `ghostty-web` executes synchronous WASM `term.write` while deferring Canvas2D drawing to `rAF`.
> - **Apples-to-apples speedups:** On completed 10 MiB ANSI VT ingestion + `requestAnimationFrame` (B1), `rex-rune-wasm` delivers **4.2–19.6× higher throughput** than `@xterm/xterm@6.0` and **2.3–2.5× higher throughput** than `ghostty-web@0.4`. On 50,000-line scrollback search (B3), Rust WASM BMH search is **9.8–18.1× faster** in the recorded 3-trial run (`benchmarks/results.json`) than `@xterm/addon-search` with exact `250/250` matches (`ghostty-web@0.4` retained only `3/250` matches despite requesting `scrollback: 60000`).
> - **`restty@0.3`:** Its `xterm` compatibility wrapper resolves `write()` callbacks synchronously after enqueuing into an asynchronous `pendingOutput` buffer, so synchronous parse/render throughput is marked `N/A` rather than misrepresented. Bundle size reflects the exact 5 files imported by `restty/dist/xterm.js` (`839.9 KiB` gzip).
> - **Palette fuzzy matching:** Benchmarking the production `fuzzyScore` in `web/src/protocol.js` (2,000 UI strings × 5 queries = 10,000 comparisons, 3-trial median, `6,229/6,229` identical hits) confirms V8 JIT JS (`5.4 ms`) beats single-call JS→WASM UTF-8 marshalling (`31.6 ms`), so Command Palette fuzzy search intentionally stays in V8 JS while all binary VT/search/copy-mode workloads run in Rust WASM.

## Quick Start

```bash
npm ci                                  # Installs test tools and the pinned esbuild minifier
npx playwright install chromium webkit  # Browser binaries for first run
npm run build                           # Builds wasm32-unknown-unknown (+simd128) & SHA-256 verified dist/manifest.json
npm run test:rust                       # cargo clippy -D warnings + cargo test (18 Rust core & WASM tests)
npm run test:unit                       # Node WASM + rev-31 schema + transport + security + memory bound unit tests
npm run test:e2e                        # Headless Chromium Playwright E2E + axe-core accessibility suite (13 suites)
npm run test:e2e -- --webkit            # Mobile keyboard checks on WebKit
(cd benchmarks && npm install) && npm run bench   # Reproduces isolated 3-trial Chromium benchmarks -> benchmarks/results.json
```

## Mobile keyboards

Tap a pane or **Take control** to start typing. Swipe the key bar for more keys, or drag the joystick beside ⌨ to move the cursor. Tap Ctrl, Alt or Shift once to arm the next key, twice to lock, and a third time to release. Paste opens a manual text field when the browser denies clipboard access.

**Settings → Keyboard** controls the key order, characters, shortcut groups, repeat timing, autocorrect, manual opening and keyboard restoration. Custom keys insert literal text without pressing Return. The browser controls whether a focus request opens the keyboard and whether haptics are available. If a floating iPad keyboard covers the prompt without resizing the visual viewport, increase **Floating keyboard space**. Set it back to zero for automatic sizing.

For device verification, take control in portrait, type and compose text near the last row, rotate to landscape, dismiss and reopen with ⌨, then switch panes during a held arrow. Check overlapping taps on Esc and Tab, then dismiss with Done and close the command palette. With **Keep Keyboard Open** enabled, switch apps, return and check that one tap on ⌨ opens the keyboard if iOS left it closed. On iPad also try Split View, a floating keyboard and a hardware keyboard. Playwright emulates viewport changes and input events. It does not run the iOS system keyboard.

## Embedding in Another Web App

1. **Content Security Policy**: Include `'wasm-unsafe-eval'` in `script-src` so browsers permit `WebAssembly.instantiateStreaming` (and serve `.wasm` with `Content-Type: application/wasm`).
2. **Stylesheet & Sized Container**: Load `dist/rex-rune.css` and mount into a container with an explicit height (e.g., `height: 100vh` or `flex: 1; min-height: 0`).
3. **Mount with an explicit transport**:

```html
<link rel="stylesheet" href="/assets/rex-rune/rex-rune.css" />
<div id="terminal-root" style="width: 100%; height: 100vh;"></div>
<script type="module">
  import { mountRexRuneClient, GatewayRexTransport } from "/assets/rex-rune/rex-rune-client.js";

  const app = mountRexRuneClient(document.getElementById("terminal-root"), {
    transport: new GatewayRexTransport({
      targetsUrl: "/api/v2/terminal/targets.json",
      wsBaseUrl: "/api/v2/terminal/ws",
    }),
    wasmUrl: "/assets/rex-rune/rex_rune_wasm.wasm",
    onAttentionChange: (summary) => console.log("Attention:", summary),
    onTitleChange: (title) => { document.title = title; },
  });
</script>
```

If the host owns a full-page shell, supply `onViewportChange({ height, offsetTop, scale, keyboardOpen })`. While open, position the shell at `offsetTop` with a fixed height of `height` CSS pixels and let the terminal fill the space below the host header. Restore the shell when `keyboardOpen` is false, including on deactivation and disposal. Without this callback, the workspace positions itself within the visible area.

## License

[MIT](LICENSE)
