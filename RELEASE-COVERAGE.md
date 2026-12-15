# Browser coverage for web client 0.3.10

The baseline was the web client at [5338d92](https://github.com/danielmapar/rex-rune-web-client/commit/5338d92c3e60db43f3184c4567c8abbe318ce332). The comparison covers the changes from Rex Rune 0.19.0 through [0.20.0](https://github.com/shuv1337/rex-rune/releases/tag/v0.20.0), [0.20.1](https://github.com/shuv1337/rex-rune/releases/tag/v0.20.1) and [0.21.0](https://github.com/shuv1337/rex-rune/releases/tag/v0.21.0). This is a browser implementation, with an optional helper for Unix gateway operators.

| Upstream change | Browser implementation | Reproducible check |
|---|---|---|
| [Toolbar and slot tabs](https://github.com/shuv1337/rex-rune/pull/355) | Inline host and session, per-slot tabs and menus, pins, swaps, independent input, one focus outline | [Workspace E2E](tests/e2e/workspace.mjs) opens two hosts, switches with a pin, checks focus, blocks a late paste, swaps slots and closes the original slot without a close RPC. The [gateway E2E](tests/e2e/gateway-slots.mjs) drives two real WebSockets with overlapping IDs and checks the surviving connection. The [benchmark](benchmarks/bench.mjs) opens four slots. |
| [Pane controls](https://github.com/shuv1337/rex-rune/pull/359) | Focus and hover controls, Reveal pane headers, shared header, explicit pane close, equal split, Zoomed, floating edges, pending Copy Mode keys | [Workspace E2E](tests/e2e/workspace.mjs) checks a saved split, restoration, controls and narrow Copy Mode. [Chromium suite](tests/e2e/run-e2e.mjs) covers floats, resize, docking and close confirmation. [Core tests](tests/unit/core.test.mjs) exercise numeric prefixes and Escape. |
| [Activity](https://github.com/shuv1337/rex-rune/pull/360) | Host status, aligned rows and selection by tab identity | [Workspace E2E](tests/e2e/workspace.mjs) regroups with the keyboard and pointer around a status change, then checks which tab Enter opens. |
| [Settings and choices](https://github.com/shuv1337/rex-rune/pull/361) | Searchable settings, permission-gated installed font discovery, local font and theme selects, responsive dialogs and stable palette selection | [Workspace E2E](tests/e2e/workspace.mjs) checks palette filtering, font choice, renderer and resize. The same test resizes an open host choice list and checks the returned ID. The [gateway E2E](tests/e2e/gateway-slots.mjs) exercises optional choice messages, background rejection and invalid IDs. No script is executed. |
| [Installed updates](https://github.com/shuv1337/rex-rune/pull/365) | An active workspace and Settings share a verified same-origin manifest check and offers a page reload for a newer deployment | [Release tests](tests/unit/release.test.mjs) cover version ordering, foreign origins, redirects, corrupt files and bad manifests. [Workspace E2E](tests/e2e/workspace.mjs) loads an update. |
| [Rex-only SSH](https://github.com/shuv1337/rex-rune/pull/369) | Separate operator helper uses direct Rex discovery or a supplied socket and a command-free OpenSSH forward | [Release tests](tests/unit/release.test.mjs) check the SSH invocation, no autostart, listener selection, explicit path, malformed endpoints and directory permissions. The [OpenSSH test](tests/integration/rex-ssh.py) checks the identity of a real Rex server over the forwarded socket. |
| [Focus, menus and tab visibility](https://github.com/shuv1337/rex-rune/pull/372) | Blur closes context menus, keeps editors and dialogs, and blocks clipboard writes. The active tab scrolls into view after title or status changes. | [Workspace E2E](tests/e2e/workspace.mjs) exercises blur, focus recovery, retained switcher and a narrow tab strip. |
| [Mullvad relay exclusion](https://github.com/shuv1337/rex-rune/pull/383) | The [gateway adapter](scripts/gateway-targets.mjs) filters authorized targets before discovery probes. The client repeats the filter and keeps personal exit nodes. | [Release tests](tests/unit/release.test.mjs) cover null tags, missing tags, multiple tags and near matches. |

| [0.21 additions](https://github.com/shuv1337/rex-rune/releases/tag/v0.21.0) | Web implementation | Validation |
|---|---|---|
| Shortcuts and actions | Optional trusted local slot, server keymaps and modes, source-labelled files, reload and copy. Only explicitly authorized host methods can be relayed. | [Two sockets](tests/e2e/gateway-slots.mjs) use overlapping IDs, exercise mode precedence and opt-out, refuse unwanted requests, and hold typing. [Unit tests](tests/unit/appearance.test.mjs) check limits, interrupted input and duplicates. [Touch tests](tests/e2e/keyboard.mjs) exercise key sequences and exclusive modes with predictions on and off. |
| Move tab | Session neighbors on the same server, no wrap or focus change | [Browser tests](tests/e2e/release.mjs) check destination order, source focus and pane IDs. |
| Fonts and cursor | Both renderers receive weights, italic and fallback order. Font Access exposes named faces where available. Browser font matching determines the final face. Blink follows the display clock. | [Browser tests](tests/e2e/release.mjs) cover both panes, reduced motion and the preview. [WASM tests](tests/unit/appearance.test.mjs) check steady and blinking styles. |
| Interface and protocol | Rounded floating panes, revision-dependent close holds and two additional untrusted resume explanations | [Close policy tests](tests/unit/appearance.test.mjs) cover the API boundaries and expiry. Browser fixtures advertise API 21, 31, 33, 41 and a future revision. They verify exact close payloads, Off, idle shells, missing process data, resume explanations and the transfer gate. |

The gateway owns HELLO/WELCOME and reports the negotiated revision in `ready`. The browser reads that value through 41. It never promotes it from `server.version`. The [protocol notes](https://github.com/shuv1337/rex-rune/blob/v0.21.0/docs/server-api41.md) describe the optional policy and audio data that the desktop terminal also leaves unused. The browser has no native package manager. Signed RPM repositories, toolkit and driver changes, and native window frames remain desktop-specific.

The browser handles window activation, display refresh and native select popups. The desktop Rune toolkit changes for X11, Wayland, ProMotion, AT-SPI and software OpenGL, the desktop installer and its publishing process do not ship in this client. A web deployment should revalidate its manifest and unversioned assets on reload or atomically switch versioned asset paths. Idle reconnect limits apply independently to each connection.

## Input and rendering limits

[Browser interaction tests](tests/e2e/release.mjs) cover the clipboard shortcut before permission resolves, rejected and manual pastes, switching panes while waiting for a reply, and keyboard navigation in Activity. The [desktop suite](tests/e2e/run-e2e.mjs) checks automatic software fallback and explicit WebGL2 selection separately.

Programs should use Unicode borders. The terminal does not switch to the DEC line-drawing character set. It parses focus mode and OSC 10/11 without sending focus reports or applying remote foreground and background colors. Shift+Enter sends Return. Remote OSC 52 clipboard writes are disabled, even when focused.

The grid stores a single code point per cell. Combining marks and emoji sequences may render or copy incompletely. The WebGL2 atlas uses a single color for each glyph. Cursor blinking uses a translucent block so the character beneath it stays visible.

## Test environments

Run the commands in [Quick Start](README.md#quick-start). Chromium covers the full suite including WebGL2, Canvas2D, mobile touch, gateway WebSockets, and axe checks. The same desktop, workspace and mobile tests run in WebKit and Firefox. Engines without WebGL2 must retain the Canvas2D fallback. Run `xvfb-run -a npm run test:e2e -- --firefox-webgl` with Mesa on Linux to exercise Firefox with WebGL2 as well. The test fails if this context is unavailable. WebKit uses synthetic touch lists where its JavaScript Touch constructor is unavailable, plus Playwright taps. All three engines exercise two WebSockets and keyboard-induced viewport offsets. Browser tests use mock hosts or a local protocol fixture. The browser and server integration tests run separately. Touch and viewport emulation cannot establish physical keyboard, haptic, GPU or device behavior. A separate Android 16 emulator run with Chrome 133 opened two slots and the Android keyboard, checked the grid against the visual viewport, and switched focus without changing the inactive terminal grid. It also checks live font weight, cursor blinking and moving a tab to the next session. See the [device checklist](README.md#mobile-keyboards) for manual checks.

### Android Chrome

Use an isolated Android emulator with Chrome already open and the first-run dialogs dismissed. Select that emulator with `ANDROID_SERIAL`. The test opens a temporary tab and serves the built client on loopback. Keep the software keyboard enabled when a hardware keyboard is attached.

```sh
npm run build
adb reverse tcp:19368 tcp:19368
adb forward tcp:19829 localabstract:chrome_devtools_remote
node tests/integration/android.mjs
adb forward --remove tcp:19829
adb reverse --remove tcp:19368
```

### Command-only SSH

Use rootless Podman and an installed Rex 1.0.1 binary compatible with Ubuntu 24.04. Repeat with the [checksum-pinned preview.3 binary](https://github.com/shuv1337/rex-rune/blob/v0.21.0/docs/server-api41.md) mounted in its place to exercise revision 41. The integration test sends the web client’s session, tab transfer and close payloads through the Rex CLI to a temporary server and verifies the resulting windows. A persistent control WebSocket checks Undo Close restoration, a shared keymap, Lua key forwarding, a named action and its relay reply. The stable binary negotiates 31. The preview is tested with both 41 and a ceiling of 33. By default the tests verify the requested durations and immediate restoration. For a separate ten-minute test, repeat the preview run with `-e REX_TEST_HOLDS=1` before the image name. It opens four independent connections and checks for restoration at 585 seconds and expiry at 605 seconds on both revisions 33 and 41. The container has only loopback networking. It creates temporary SSH keys and starts its own Rex and OpenSSH servers. The test compares the server's instance ID before and after forwarding, and checks that other users cannot access the local socket.

```sh
podman build -t localhost/rex-fixture:check tests/integration
podman run --rm --network=none --security-opt label=disable \
  -v "$(command -v rex):/usr/local/bin/rex:ro" -v "$PWD:/project:ro" localhost/rex-fixture:check
```

### Paired desktop GPU timing

Build web client 0.2.3 at `33b9cae` in a separate directory, then build this checkout. Install Chrome on Linux and run `npm ci --prefix benchmarks` here. Run `REX_BENCH_BASELINE=/path/to/earlier/checkout npm run bench -- --chrome`. The hardware run records the renderer name, alternates the order of two builds for seven trials per engine and writes `benchmarks/hardware.json`. Each quartile array gives Q1, median and Q3 in milliseconds. Check the reported renderer before interpreting the results.
