# Rex Rune Web Client

> **Independent project.** This web client is separate from [Rex Rune](https://github.com/shuv1337/rex-rune). It is not part of Rex Rune and is not maintained by its developers. Please [report web client bugs and request features here](https://github.com/danielmapar/rex-rune-web-client/issues).

A browser terminal for [Superlogical Rex](https://www.superlogical.com/rex/) built with Rust WebAssembly, WebGL2 and a Canvas2D fallback. The web client has its own version numbers and connects through a gateway that negotiates the Rex API. The stable server baseline is Rex 1.0.1 (revision 31).

## What's new in web client 0.3.10

When you press **Ctrl+Shift+V**, the terminal holds subsequent keystrokes until it has read the clipboard and the gateway has accepted the paste. If the paste is interrupted, check the command in the terminal before continuing. Only one paste or Rex action can run at a time in each slot. A second paste prompts you to review the terminal and retry it. When a connection drops or you change tabs, a warning tells you if queued input was discarded. Delayed pane replies preserve focus on pane controls, Find, toolbar controls, session rows, Activity and the sidebar filter.

New installations default to **Automatic** under Settings → Terminal → Rendering engine. This prefers WebGL2 on hardware and uses Canvas2D when the browser reports a major performance limitation or identifies SwiftShader, llvmpipe or softpipe. The renderer name is checked locally. Browsers can withhold it. Existing renderer preferences stay in place.

Find keeps the selection during redraws. Moving a tab respects subsequent navigation. After a sign-in refresh the client asks you to review discarded input before typing again. Mouse motion stays out of the reconnect buffer.

When a tab is synchronizing or reconnecting, interrupted typing opens a prompt for review. Press Escape or select **Review terminal** to continue. Spaces and Enter keep the prompt open. Late tab, split, float and undo responses respect a newer tab selection. Held shortcut prefixes work until the sequence timeout. Terminals without SGR mouse reporting retain local selection and scrolling.

In 0.3.3, selecting a cached tab displays it immediately. Holding a shortcut no longer creates additional tabs. Settings keeps an update indicator after the notification disappears.

The 0.3.2 release shares sizing and zoom logic across the two renderers and restores full compiler optimization for the WebAssembly terminal. The 0.3.1 patch keeps touch shortcuts in the active Rex mode, protects incomplete commands when shortcuts overlap, and keeps tab pins through reconnects and transfers.

See the [feature and test matrix](RELEASE-COVERAGE.md) for the browser workflows from [Rex Rune 0.20.0](https://github.com/shuv1337/rex-rune/releases/tag/v0.20.0), [0.20.1](https://github.com/shuv1337/rex-rune/releases/tag/v0.20.1) and [0.21.0](https://github.com/shuv1337/rex-rune/releases/tag/v0.21.0).

- **Moving tabs** — Choose **Move tab to previous session** or **Move tab to next session** in Commands. The tab moves to the end of the adjacent session on that host. You stay in the current session. Both actions can be assigned keys in Settings → Shortcuts. Requires API 22 or newer.
- **Terminal appearance** — Choose font weights, italic text and fallback families in Settings → Terminal. Changes apply to every open slot. Automatic bold aims for 300 above the regular weight. Enable cursor blinking with a preset or a custom 400–10,000 ms cycle. Off is the default. Force style overrides a program’s steady cursor request. Reduced motion keeps the cursor steady.
- **Interface** — Enable rounded corners on floating panes. Set Undo Close to Off, 30 seconds, one minute, two minutes or five minutes. API 33+ honors custom durations. API 20–32 uses one minute unless Off. Earlier revisions cannot restore closed programs. With **If a program is running**, verified idle shells can skip confirmation with a ten-minute hold on API 33+. Missing process data keeps the question.
- **Shared config** — With a trusted local connection, use that machine’s shortcuts, modes and named actions in remote sessions. Settings → Shortcuts lists config paths and lets you turn sharing off. Commands can reload either config or copy its reported path. See [Gateway configuration](#gateway-configuration).
- **Workspace slots** — Open **⋯** and choose a host under **Add workspace slot**. Up to four slots can run side by side, each with its own connection, session, tab strip and terminal input. Use **⋯** to swap slots, switch sessions or split the focused pane. **Close slot** disconnects that view and leaves the remote session running. **Close pane** ends its process.
- **Tabs and focus** — Right-click a tab to pin it to the toolbar, mute it or move it between sessions on that host. Drag tabs to reorder them, double-click to rename and middle-click to close. Title and status changes keep the selected tab visible. Switching apps closes context menus and clears the focus outline. Other dialogs stay open. Terminal escape sequences cannot write to the clipboard.
- **Panes** — Hover a header for controls or choose **Reveal pane headers**. A single pane in a wide slot shares the slot header. Double-click a divider to restore a 50/50 split. Click **Zoomed** to bring back the other panes. Compact mode keeps floating edges visible. Copy Mode shows the selection style and pending keys, including on narrow screens.
- **Activity** — Use **Ctrl+Shift+A**, then ↑/↓ to select a tab. Switch between **By session** and **By priority** with ←/→ or the sidebar buttons. Enter opens the same selection even after regrouping.
- **Settings** — Search by control name, press Enter to jump to it, and choose a local monospace font or theme without leaving Settings. Where the browser supports Local Font Access, **Show installed fonts** requests permission to list fonts on this device. Only the chosen family and its reported weights are saved. The workspace checks the host’s web manifest during active use and when you open **Updates**. If a newer web client is deployed, **Reload to finish** reconnects the page. Local slots and selections reset.

The browser uses the host's authenticated HTTP/WebSocket gateway. Native display drivers, desktop window management, the Rune toolkit and desktop installer remain specific to the desktop app. The web client does not install software, scan a tailnet or run SSH in the browser.

## Gateway configuration

The gateway controls which targets the user can access. In a Node.js 22+ gateway, import `discoverTargets` from `rex-rune-web-client/gateway-targets` and call `await discoverTargets(authorizedInventory, probe)`. Give it the records this user may access and a function that resolves to `true` for an available Rex server. The adapter runs `filterTargets` before calling the probe and returns only `id`, `label` and `available`. Recheck authorization at WebSocket connection time. It skips the exact Tailscale `tag:mullvad-exit-node` tag in `Tags` or `tags`, keeping personal exit nodes. The browser also filters the list before choosing a target. To share concurrent probes, create a single `const discover = createTargetDiscovery(probe, 5000, 3000)` per authorized inventory and call `await discover(authorizedInventory)` for each request. Import the factory from the same module. Set an opaque `endpointVersion` on each record and change it whenever the destination changes. Clones with the same ID and version share a check. Without a version, keep the records immutable and replace them on change. A factory holds up to 256 cache entries and runs up to four probes across all lookups. The whole lookup has a three-second deadline. The second argument sets cache lifetime in milliseconds and the third sets the overall timeout. Up to 64 extra probes can wait. Unchecked targets are reported unavailable. Read `discover.stalled` to count timed-out probes still occupying slots. If a probe ignores cancellation, terminate the unresponsive workers before calling `discover.reset()` to clear their slots. Honor the second argument, an AbortSignal, to release resources even on timeout. Rate-limit the gateway endpoint.

### Optional server config

Only enable this for trusted servers authorized by your gateway. In the options to `mountRexRuneClient`, set `configTargets` to the approved target IDs and `localTargetId` to the ID of this computer. The client uses an existing slot and never starts a local server. With neither option set the client sends no config requests. The target list and server labels cannot opt in a host.

Allow `client.keymap`, `server.config_reload`, `client.key`, `client.action` and `client.reply` only where appropriate. The gateway must forward the corresponding Rex events. Local bindings and unbindings win over the host’s. A Lua function bound directly to a key stays on its own host. Use a named `rex.action` for a portable command. The local server runs the action with the selected host name and remote session and pane IDs. No script executes in the page.

Use HTTPS or localhost for shared actions. The relay uses Web Crypto to create a unique destination for each action. Once started, an action may finish on its original pane if the browser loses focus. Switching panes, tabs or connections invalidates the destination. Queued typing still requires uninterrupted focus.

Host calls require an explicit `relayMethods` array such as `["session.list", "block.method:program_status"]`. Enforce the same or narrower permissions on the gateway. A call needs the current action’s random destination ID. Only one call may run at a time. Overlapping calls are refused. Each action is limited to 64 calls, with an eight-second timeout per call and no retries. Relayed session, window and pane selectors must match the active destination, including lists of IDs. Client control, attachment, pane ownership changes, data channels, server stop, Tailscale and changes to the host list are excluded. Typing waits for the action. Changes to the input destination invalidate queued input.

### SSH forwarding

For a Rex-only SSH gateway, an operator can run the optional [OpenSSH helper](scripts/forward-rex.mjs) on a Unix gateway host with Node.js. Configure a trusted SSH alias and host key first. Use an unused path in a private directory owned by the gateway user.

```sh
socket_dir=$(mktemp -d)
node scripts/forward-rex.mjs my-rex-alias "$socket_dir/rex.sock"
```

The helper asks Rex for its primary Unix listener with autostart disabled and uses command-free OpenSSH forwarding. Pass the remote socket as a third argument to skip discovery. Map the local socket to an allowed gateway target and keep the helper running while connected. Supply arguments only from trusted operator configuration. Never pass browser input or expose socket paths to the browser.

## Architecture

- **`crates/rex-rune-core` (`#![forbid(unsafe_code)]`, zero external crates)**:
  - High-throughput VT500/XTerm/SGR/TrueColor parser (semicolon & ITU T.416 colon forms, SGR `4:1..4:5` underline styles, safe consumption of SGR 58/59 without corrupting pen state, DEC `?1048`/`?1049`/`?2026`, `OSC 0/2/7/8/9;4/10/11/133/7501/7577`, `OSC 52` blocked for security).
  - Circular scrollback ring buffer (up to 100,000 lines per pane, strictly bounded by a 16M-cell / `256 MiB` grid memory budget — distinct from bounded WASM linear memory overhead such as `Row` headers and the reusable `<= 8 MiB` I/O bridge buffer — enforced by paragraph-aware backward pre-trimming plus two-phase compact intermediate reflow resize that preserves 100% of retained history across any mixed-content widening with zero premature eviction and restores configured scrollback allowance when geometry permits), explicit early-wrap wide-character padding tracking (`Row::early_wrap_pad`) preserved across unrelated edits, pending-wrap preservation across primary & alternate-screen resize, reflow-remapped OSC 133 prompt marks (including marks originating on wrapped continuation rows placed on exact destination rows), O(1) sparse monotonic `u32` OSC 8 hyperlinks (`Row::links` optional `4 B/cell` only on rows containing links, deduplicated `Rc<str>`, separately bounded to `<= 2 MiB` URI bytes / `2 KiB` per URI, zero scrollback scanning, zero ID reuse), and wide CJK/emoji boundary invariants across `feed`/`ICH`/`DCH`/`ECH`/`EL`/`ED`.
  - Deterministic `GHOSTSNP` v1 binary snapshot framing with full `(type || len || payload)` Castagnoli CRC-32C verification (tested against official RFC 3720 Appendix B.4 vectors; zero checksums rejected and parser reset on checksum failure) + nonce-authenticated `ESC _ rex1;<nonce>;<json> ESC \` APC demuxer.
  - Boyer-Moore-Horspool scrollback search engine with linear-time O(N) KMP streaming wrapped-paragraph scanning (precomputing the KMP LPS table once per search across all wrapped paragraphs), exact cross-row wrapped highlighting (excluding early-wrap padding), and full Vim Copy Mode state machine (`hjkl`, `w/b/e`, `v/V/Ctrl+V`, numeric counts like `2yy`, `/` & `?` search handoff, `y` yank, zero PTY leaks).
- **`crates/rex-rune-wasm` (zero `unsafe { ... }` blocks, zero `wasm-bindgen` glue)**:
  - Compiles in `~1s` to a **50.2 KiB gzipped** (`122.9 KiB` / `125,847` bytes raw) WebAssembly module.
  - Fail-closed `8 MiB` I/O buffer bounds on every exported entry point and flat `#[repr(C)]` 16-byte `Cell` linear memory streamed directly to WebGL2 (`Uint32Array` view over `wasm.memory.buffer` → `gl.bufferSubData` → `gl.drawArraysInstanced`, full 16-bit atlas slots starting at `min(2048, MAX_TEXTURE_SIZE)` with strict physical `MAX_TEXTURE_SIZE` bounds enforcement, on-demand growth up to `4096×4096`, multi-pass overflow batching so visible glyphs are never dropped at `1×`/`2×`/`3×` DPR, and deliberate Canvas2D fallback if GPU texture limits cannot hold the atlas or on context loss).
- **`web/src/` (Zero-framework ESM, zero external CDN dependencies)**:
  - Canonical Rex 1.0.1 API Revision 31 schema adapters (`rex-schema.js`) and pluggable transports (`GatewayRexTransport` requiring explicit endpoints with direct Rex + gateway `rex.event` unwrapping for real `block_event` / `session_event` frames, `MockRexTransport` with rev-31 validation, or custom adapter).
  - Terminal workflows include a single working toolbar, right-click menus on tabs/sessions/panes, inline tab renaming, recursive splits + pointer drag-resize + draggable/resizable/minimizable floating panes (with `session.move_block` docking for server-managed floats), fuzzy Command Palette (`Ctrl+Shift+P`), Session Switcher (`Ctrl+K`), Undo Close (`Ctrl+Shift+U`), Scrollback Search (`Ctrl+Shift+F`), Vim Copy Mode (`Ctrl+Shift+X`), OSC 133 prompt jumping, Activity Center (`By priority` / `By session`, startup `program_status` sync, multi-record OSC 7501 & `program_status_removed` `{ ids }`, and Rex string `progress_report` states), Listening Ports (joining top-level `processes[]` by `pid` + partial/unsupported/truncated notices), Program Resume (with `Untrusted` badges for non-`trusted === true` records & POSIX-quoted commands), Remote Directory Picker (`file://` `pwd` decoding & unsafe-name blocking), 18 WCAG-AA audited Rex Rune themes (Midnight default) + Ghostty theme import, strict zero-`'unsafe-inline'` CSP standalone harness, and accessible Settings (`Ctrl+,`).

## Browser benchmarks

The [paired hardware run](benchmarks/hardware.json) compares 0.2.3 with 0.3.0 on the same Intel Iris Xe in Chrome 159. Seven trials alternate builds for each renderer and the four-slot workspace. The workstation was shared with other jobs. Use the quartiles and raw slot samples when interpreting the medians. The CJK and TUI timings measure frame submission. Display and compositor latency are separate.

### Software rendering comparison for 0.2.1

Run `npm run build` and `npm run bench` after installing the benchmark dependencies. To compare against an earlier built checkout, set `REX_BENCH_BASELINE` to its directory. The [recorded results](benchmarks/results.json) use three trials per engine, a fresh browser context for each trial and the median of each metric. Chromium 156 ran headless with ANGLE SwiftShader software WebGL2. The times below are in milliseconds. Lower is faster.

| Engine | Gzip KiB | 10 MiB parse | Parse + frame | TUI p99 | CJK p99 | Search 50k lines | Hits | Four panes, 100 bursts |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| rex-rune-wasm (webgl2) | 62 | 130.9 | 132.1 | 0.3 | 2.7 | 10.9 | 250 | 805.7 |
| rex-rune-wasm (canvas2d) | 65.8 | 80.1 | 86.9 | 1.4 | 26.7 | 10.4 | 250 | 90.2 |
| xterm@6.0 (DOM baseline) | 101.2 | 703.3 | 704.4 | 7.6 | 27.7 | 122.7 | 250 | 38.9 |
| xterm@6.0 + WebGL2 | 136.2 | 1847 | 1847.8 | 21.3 | 8.5 | 140.4 | 250 | 101.9 |
| ghostty-web@0.4 | 188.1 | 192 | 209.8 | 0.3 | 0.3 | 15.3 | 3 | 137.7 |
| restty@0.3 | 839.9 | — | — | — | — | — | — | — |

The [paired run](https://github.com/danielmapar/rex-rune-web-client/actions/runs/49401640271) alternated [0.1.0](https://github.com/danielmapar/rex-rune-web-client/commit/5338d92) and [0.2.1](https://github.com/danielmapar/rex-rune-web-client/commit/d1d14bf) on one runner. For the mixed CJK redraws, the Canvas2D p99 fell from 94 to 26.7 ms while the WebGL2 p99 rose from 1.6 to 2.7 ms. The WebGL2 median held at 0.2 ms. In the four-pane burst test, xterm DOM finished sooner than either Rex renderer. These are submission timings on a software renderer. Hardware, fonts and system load can change them.

The benchmarked 0.2.1 production build totals **142.3 KiB** compressed, including all modules, CSS and WebAssembly. Engine sizes in the table count the dependencies in the benchmark harness. The separate four-slot run sent 100 bursts of 80 lines to each of four Canvas2D terminals in the actual workspace. Timing starts before the first burst and ends on the first animation frame after all four terminals submit their draws. The median for all 32,000 lines was **27.1 ms**.

- Parse + frame and the four-pane burst test include a final animation frame. The TUI and CJK columns measure each engine's submit or callback API. Those APIs can defer drawing. A separate synchronous 1-pixel WebGL2 readback took 78.3 ms at the median on SwiftShader.
- The search has 250 expected hits. The ghostty-web run retained only three. The restty wrapper acknowledged queued input before processing it, so completion times are unavailable.
- For 10,000 fuzzy comparisons, JavaScript took 4.6 ms and individual WebAssembly calls took 37 ms. Both returned 6,229 hits.

## Quick Start

```bash
npm ci                                  # Installs test tools and the pinned esbuild minifier
npx playwright install chromium webkit firefox  # Browser binaries for first run
npm run build                           # Builds wasm32-unknown-unknown (+simd128) & SHA-256 verified dist/manifest.json
npm run test:rust                       # cargo clippy -D warnings + cargo test (18 Rust core & WASM tests)
npm run test:unit                       # Node WASM + rev-31 schema + transport + security + memory bound unit tests
npm run test:e2e                        # Chromium workspace, mobile, gateway and accessibility tests
npm run test:e2e -- --webkit            # Full WebKit suite including mobile controls
npm run test:e2e -- --firefox           # Full Firefox suite including Canvas2D fallback
npm run test:e2e -- --chrome            # Optional installed Chrome on Linux with ANGLE OpenGL
(cd benchmarks && npm ci) && npm run bench   # Reproduces isolated 3-trial Chromium benchmarks -> benchmarks/results.json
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
    manifestUrl: "/assets/rex-rune/manifest.json",
    onAttentionChange: (summary) => console.log("Attention:", summary),
    onTitleChange: (title) => { document.title = title; },
  });
</script>
```

Serve the built files and manifest together from the same origin. The optional `manifestUrl` is a deployment check. For an upgrade, it verifies the size and SHA-256 digest of every runtime file against the manifest before offering a reload. It requires HTTPS or localhost for Web Crypto. Module additions and removals are allowed inside the same build directory. Invalid layouts require a manual reload once deployment finishes. Open tabs running 0.2.3 need one manual reload to pick up the new client. It trusts the host and does not authenticate a release signature. A custom transport can enable extra slots by implementing `fork()` to return a fresh, independent adapter. Keep the object returned by `mountRexRuneClient` for `onActivate()`, `onDeactivate()`, `getAttentionSummary()` and `dispose()` across all slots.

For script prompts, call `await app.choose("Select a project", [{ id: "src", label: "Source" }])`. It returns the selected ID or `null` on cancellation. The host handles the result. No script text is sent to a terminal.

A trusted gateway can opt in to the same UI with `allowChoices: true` in the transport constructor. The default is off. This is an optional web gateway extension. Send a top-level WebSocket message such as `{"type":"choice.request","id":"p1","title":"Project","choices":[{"id":"src","label":"Source"}]}`. The client replies on that socket with `{"type":"choice.result","id":"p1","result":"src"}` or a null result on cancellation or when the slot lacks focus. Use unique request IDs, 1–100 choices with distinct IDs, printable labels up to 256 characters, and IDs of 1–96 ASCII letters, digits or `_.:-`. Ignore unrecognized replies and expire pending requests on disconnect. Never forward terminal output as a gateway request.

Use revalidation for the manifest and unversioned files, or serve versioned asset directories with a stable manifest URL. Each connection has its own idle timeout, so using one slot does not silently extend another host's login.

If the host owns a full-page shell, supply `onViewportChange({ height, offsetTop, scale, keyboardOpen })`. While open, position the shell at `offsetTop` with a fixed height of `height` CSS pixels and let the terminal fill the space below the host header. Restore the shell when `keyboardOpen` is false, including on deactivation and disposal. Without this callback, the workspace positions itself within the visible area.

## License

[MIT](LICENSE)
