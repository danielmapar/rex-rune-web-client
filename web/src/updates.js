// The build checks this value against package.json. Compare the running code
// with the host's deployment, never with the desktop project's releases.
export const CLIENT_VERSION = "0.2.0";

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
  return data.version;
}

export function isUpgrade(version, current = CLIENT_VERSION) {
  const remote = version.split(".").map(Number);
  const local = current.split(".").map(Number);
  const index = remote.findIndex((part, i) => part !== local[i]);
  return index >= 0 && remote[index] > local[index];
}
