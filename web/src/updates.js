// The build checks this value against package.json. Compare the running code
// with the host's deployment, never with the desktop project's releases.
export const CLIENT_VERSION = "0.2.3";

// Single source for the build inputs and the runtime integrity check.
export const DEPLOYMENT_FILES = Object.freeze([
  "updates.js",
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

export async function deployedVersion(manifestUrl) {
  const url = new URL(manifestUrl, location.href);
  if (url.origin !== location.origin) throw new Error("Expected a same-origin manifest");
  const response = await fetch(url, { cache: "no-store", redirect: "error", credentials: "same-origin" });
  if (!response.ok) throw new Error("Manifest unavailable");
  const data = await response.json();
  if (data?.package !== "rex-rune-web-client" || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(data.version) ||
      !/^[a-f0-9]{64}$/.test(data.files?.["rex-rune-client.js"]?.sha256)) {
    throw new Error("Invalid deployment manifest");
  }
  if (isUpgrade(data.version)) {
    // Check the deployed build before offering a reload. Only read known
    // public asset names, never URLs or arbitrary paths from a manifest.
    if (!globalThis.crypto?.subtle) throw new Error("Update checks require a secure context");
    const unexpected = Object.keys(data.files).some(name => name !== "LICENSE" && !DEPLOYMENT_FILES.includes(name));
    if (unexpected || DEPLOYMENT_FILES.some(name => !Object.hasOwn(data.files, name))) {
      throw new DeploymentLayoutChanged("Unexpected deployment file list");
    }
    await Promise.all(DEPLOYMENT_FILES.map(async name => {
      const file = data.files[name];
      if (!/^[a-f0-9]{64}$/.test(file?.sha256) || !Number.isSafeInteger(file?.bytes) ||
          file.bytes <= 0 || file.bytes > 8 * 1024 * 1024) throw new Error("Invalid deployment asset");
      const asset = await fetch(new URL(name, url), { cache: "reload", redirect: "error", credentials: "same-origin" });
      if (!asset.ok) throw new Error("Incomplete deployment");
      const bytes = await asset.arrayBuffer();
      if (bytes.byteLength !== file.bytes) throw new Error("Deployment size mismatch");
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      if (Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") !== file.sha256) throw new Error("Deployment digest mismatch");
    }));
  }
  return data.version;
}

export function isUpgrade(version, current = CLIENT_VERSION) {
  const remote = version.split(".").map(Number);
  const local = current.split(".").map(Number);
  const index = remote.findIndex((part, i) => part !== local[i]);
  return index >= 0 && remote[index] > local[index];
}
