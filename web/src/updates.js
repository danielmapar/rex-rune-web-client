// The build checks this value against package.json. Compare the running code
// with the host's deployment, never with the desktop project's releases.
export const CLIENT_VERSION = "0.3.10";

// Single source for the build inputs and the runtime integrity check.
export const DEPLOYMENT_FILES = Object.freeze([
  "updates.js",
  "appearance.js",
  "ui/appearance.js",
  "ui/closing.js",
  "ui/chrome.js",
  "ui/config.js",
  "rex_rune_wasm.wasm",
  "wasm-bridge.js",
  "renderer-webgl2.js",
  "renderer-canvas2d.js",
  "rex-schema.js",
  "protocol.js",
  "transport.js",
  "themes.js",
  "keymap.js",
  "rex-rune-client.js",
  "rex-rune.css",
  "ui/dom.js",
  "ui/context-menu.js",
  "ui/palette.js",
  "ui/activity.js",
  "ui/modals.js",
  "ui/keybar.js",
  "ui/terminal-input.js",
  "ui/slots.js",
  "ui/workspace.js",
]);

export class DeploymentLayoutChanged extends Error {}

export function isUpgrade(version, current = CLIENT_VERSION) {
  const remote = version.split(".").map(Number);
  const local = current.split(".").map(Number);
  const index = remote.findIndex((part, i) => part !== local[i]);
  return index >= 0 && remote[index] > local[index];
}

// Only public build artifacts in the manifest directory are eligible. A new
// release may split or remove modules. Validate the entire list before I/O.
function deploymentAssets(files) {
  const names = Object.keys(files);
  const required = ["rex-rune-client.js", "rex-rune.css", "rex_rune_wasm.wasm"];
  if (names.length > 64 || required.some(name => !Object.hasOwn(files, name)) ||
      names.some(name => name !== "LICENSE" && !/^(?:ui\/)?[a-z][a-z0-9_-]{0,79}\.(?:js|css|wasm)$/.test(name))) {
    throw new DeploymentLayoutChanged("Unexpected deployment file list");
  }
  let total = 0;
  for (const name of names) {
    const { bytes, sha256 } = files[name] ?? {};
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 8388608 ||
        (total += bytes) > 16777216 || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error("Invalid deployment asset");
    }
  }
  return names;
}

async function read(url, limit, signal, cache) {
  const response = await fetch(url, { cache, signal, redirect: "error", credentials: "same-origin" });
  if (!response.ok || !response.body) throw new Error("Incomplete deployment");
  const reader = response.body.getReader();
  const bytes = new Uint8Array(limit);
  let offset = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return bytes.subarray(0, offset);
    if (value.length + offset > limit) {
      void reader.cancel().catch(() => {});
      throw new Error("Deployment size mismatch");
    }
    bytes.set(value, offset);
    offset += value.length;
  }
}

async function verify(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const json = await read(url, 65536, controller.signal, "no-store");
    const data = JSON.parse(new TextDecoder().decode(json));
    if (data?.package !== "rex-rune-web-client" || typeof data.version !== "string" ||
        !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(data.version) ||
        !/^[a-f0-9]{64}$/.test(data.files?.["rex-rune-client.js"]?.sha256)) throw new Error("Invalid deployment manifest");
    if (isUpgrade(data.version)) {
      if (!globalThis.crypto?.subtle) throw new Error("Update checks require a secure context");
      const names = deploymentAssets(data.files);
      async function worker() {
        while (names.length) {
          const name = names.pop();
          const file = data.files[name];
          const bytes = await read(new URL(name, url), file.bytes, controller.signal, "reload");
          if (bytes.length !== file.bytes) throw new Error("Deployment size mismatch");
          const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
          if (Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") !== file.sha256) throw new Error("Deployment digest mismatch");
        }
      }
      await Promise.all(Array.from({ length: 4 }, worker));
    }
    return data.version;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

const checks = new Map();
export async function deployedVersion(manifestUrl, { fresh = false } = {}) {
  const url = new URL(manifestUrl, location.href);
  if (url.origin !== location.origin || !/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error("Expected a same-origin manifest");
  }
  const cached = checks.get(url.href);
  if (cached && (cached.pending || (!fresh && performance.now() < cached.until))) return cached.promise;
  for (const [key, check] of checks) if (!check.pending && performance.now() >= check.until) checks.delete(key);
  if (checks.size >= 16 && !cached) throw new Error("Too many deployments");
  const entry = { pending: true };
  entry.promise = verify(url).then(version => {
    entry.pending = false;
    entry.until = performance.now() + 30000;
    return version;
  }, error => {
    checks.delete(url.href);
    throw error;
  });
  checks.set(url.href, entry);
  return entry.promise;
}

// One watcher per workspace. Only check during active use. An idle terminal
// must not keep an authenticated browser session alive.
export function watchDeployment(slots, manifestUrl) {
  let stopped = false, lastCheck = performance.now();
  async function check() {
    const slot = slots.selected;
    if (stopped || !slot?.active || document.hidden || !slot.windowFocused || Date.now() - slot.lastOperatorActivityAt > 60000 ||
        performance.now() - lastCheck < 30000) return;
    lastCheck = performance.now();
    try {
      const version = await deployedVersion(manifestUrl);
      if (!stopped && isUpgrade(version) && slots.selected?.active) {
        stop();
        slots.upgrade = version;
        slots.selected._scheduleChromeRender();
        slots.selected._toast("Web client " + version + " is available. Open Settings → Updates to reload.", "info");
      }
    } catch { /* Report failures only for an explicit check in Settings. */ }
  }
  const timer = setInterval(check, 60000);
  window.addEventListener("focus", check);
  function stop() {
    stopped = true;
    clearInterval(timer);
    window.removeEventListener("focus", check);
  }
  return stop;
}
