# Browser coverage for web client 0.2.3

The baseline was the web client at [5338d92](https://github.com/danielmapar/rex-rune-web-client/commit/5338d92c3e60db43f3184c4567c8abbe318ce332). The comparison covers the changes from Rex Rune 0.19.0 through [0.20.0](https://github.com/shuv1337/rex-rune/releases/tag/v0.20.0) and [0.20.1](https://github.com/shuv1337/rex-rune/releases/tag/v0.20.1). This is a browser implementation, with an optional helper for Unix gateway operators.

| Upstream change | Browser implementation | Reproducible check |
|---|---|---|
| [Toolbar and slot tabs](https://github.com/shuv1337/rex-rune/pull/355) | Inline host and session, per-slot tabs and menus, pins, swaps, independent input, one focus outline | [Workspace E2E](tests/e2e/workspace.mjs) opens two hosts, switches with a pin, checks focus, blocks a late paste, swaps slots and closes the original slot without a close RPC. The [gateway E2E](tests/e2e/gateway-slots.mjs) drives two real WebSockets with overlapping IDs and checks the surviving connection. The [benchmark](benchmarks/bench.mjs) opens four slots. |
| [Pane controls](https://github.com/shuv1337/rex-rune/pull/359) | Focus and hover controls, Reveal pane headers, shared header, explicit pane close, equal split, Zoomed, floating edges, pending Copy Mode keys | [Workspace E2E](tests/e2e/workspace.mjs) checks a saved split, restoration, controls and narrow Copy Mode. [Chromium suite](tests/e2e/run-e2e.mjs) covers floats, resize, docking and close confirmation. [Core tests](tests/unit/core.test.mjs) exercise numeric prefixes and Escape. |
| [Activity](https://github.com/shuv1337/rex-rune/pull/360) | Host status, aligned rows and selection by tab identity | [Workspace E2E](tests/e2e/workspace.mjs) regroups with the keyboard and pointer around a status change, then checks which tab Enter opens. |
| [Settings and choices](https://github.com/shuv1337/rex-rune/pull/361) | Searchable settings, permission-gated installed font discovery, local font and theme selects, responsive dialogs and stable palette selection | [Workspace E2E](tests/e2e/workspace.mjs) checks palette filtering, font choice, renderer and resize. The same test resizes an open host choice list and checks the returned ID. The [gateway E2E](tests/e2e/gateway-slots.mjs) exercises optional choice messages, background rejection and invalid IDs. No script is executed. |
| [Installed updates](https://github.com/shuv1337/rex-rune/pull/365) | Settings checks a same-origin web manifest and offers a page reload for a newer deployment | [Release tests](tests/unit/release.test.mjs) cover version ordering, foreign origins, redirects, corrupt files and bad manifests. [Workspace E2E](tests/e2e/workspace.mjs) loads an update. |
| [Rex-only SSH](https://github.com/shuv1337/rex-rune/pull/369) | Separate operator helper uses direct Rex discovery or a supplied socket and a command-free OpenSSH forward | [Release tests](tests/unit/release.test.mjs) check the SSH invocation, no autostart, listener selection, explicit path, malformed endpoints and directory permissions. The [OpenSSH test](tests/integration/rex-ssh.py) checks the identity of a real Rex server over the forwarded socket. |
| [Focus, menus and tab visibility](https://github.com/shuv1337/rex-rune/pull/372) | Blur closes context menus, keeps editors and dialogs, and blocks clipboard writes. The active tab scrolls into view after title or status changes. | [Workspace E2E](tests/e2e/workspace.mjs) exercises blur, focus recovery, retained switcher and a narrow tab strip. |
| [Mullvad relay exclusion](https://github.com/shuv1337/rex-rune/pull/383) | The [gateway adapter](scripts/gateway-targets.mjs) filters authorized targets before discovery probes. The client repeats the filter and keeps personal exit nodes. | [Release tests](tests/unit/release.test.mjs) cover null tags, missing tags, multiple tags and near matches. |

The browser handles window activation, display refresh and native select popups. The desktop Rune toolkit changes for X11, Wayland, ProMotion, AT-SPI and software OpenGL, the desktop installer and its publishing process do not ship in this client. A web deployment should revalidate its manifest and unversioned assets on reload or atomically switch versioned asset paths. Idle reconnect limits apply independently to each connection.

## Test environments

Run the commands in [Quick Start](README.md#quick-start). Chromium covers the full suite including WebGL2, Canvas2D, mobile touch, gateway WebSockets, and axe checks. WebKit runs the shared workspace and mobile cases. Firefox runs the shared desktop, touch slot and keyboard cases. All three engines exercise two WebSockets and keyboard-induced viewport offsets. Browser tests use mock hosts or a local protocol fixture. Touch and viewport emulation cannot establish physical keyboard, haptic, GPU or device behavior. A separate Android 16 emulator run with Chrome 133 opened two slots and the Android keyboard, checked the grid against the visual viewport, and switched focus without changing the inactive terminal grid. See the [device checklist](README.md#mobile-keyboards) for manual checks.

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

Use rootless Podman and an installed Rex 1.0.1 binary compatible with Ubuntu 24.04. The container has only loopback networking. It creates temporary SSH keys and starts its own Rex and OpenSSH servers. The test compares the server's instance ID before and after forwarding, and checks that other users cannot access the local socket.

```sh
podman build -t localhost/rex-fixture:check tests/integration
podman run --rm --network=none --security-opt label=disable \
  -v "$(command -v rex):/usr/local/bin/rex:ro" -v "$PWD:/project:ro" localhost/rex-fixture:check
```

### Paired desktop GPU timing

Build the original web client at `5338d92` in a separate directory, then build this checkout. Install Chrome on Linux and run `npm ci --prefix benchmarks` here. Run `REX_BENCH_BASELINE=/path/to/earlier/checkout npm run bench -- --chrome`. The hardware run records the renderer name, alternates the order of two builds for seven trials per engine and writes `benchmarks/hardware.json`. Each quartile array gives Q1, median and Q3 in milliseconds. Check the reported renderer before interpreting the results.
