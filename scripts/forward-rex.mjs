#!/usr/bin/env node
// Optional Unix gateway operator tool. No client or HTTP values are accepted.
// The gateway's existing target allowlist maps an ID to the local socket.
import { execFileSync, spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function socketPath(value) {
  // OpenSSH parses colons and % tokens in -L specifications.
  if (typeof value !== "string" || !value.startsWith("/") || /[:%\x00-\x1f\x7f]/.test(value) ||
      value.endsWith("/") || path.normalize(value) !== value || Buffer.byteLength(value) > 103) {
    throw new Error("Expected an absolute Unix socket path");
  }
  return value;
}

export function statusSocket(output) {
  const status = JSON.parse(output.slice(output.indexOf("{")));
  const listener = Array.isArray(status.listeners) && status.listeners.find(
    item => item?.primary === true && item.transport === "unix" && Array.isArray(item.addresses));
  const address = listener?.addresses?.[0] ?? (status.endpoint?.startsWith("unix://") && status.endpoint.slice(7));
  return socketPath(address);
}

export function forwardArgs(host, local, remote, run = execFileSync) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(host)) throw new Error("Use a configured SSH host alias");
  const dir = path.dirname(socketPath(local));
  const stat = lstatSync(dir);
  if (realpathSync(dir) !== dir || !stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error("Use a private directory owned by the gateway user");
  }
  const options = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=10", "-oForwardAgent=no"];
  const socket = remote ? socketPath(remote) : statusSocket(run("ssh",
    [...options, host, "rex server status --json --autostart=false"],
    { encoding: "utf8", timeout: 15000, maxBuffer: 256 * 1024, stdio: ["ignore", "pipe", "inherit"] }));
  return [...options, "-N", "-oExitOnForwardFailure=yes", "-oStreamLocalBindUnlink=no",
    "-oStreamLocalBindMask=0177", "-L", local + ":" + socket, host];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [, , host, local, remote] = process.argv;
    if (!host || !local || process.argv.length > 5) throw new Error("Usage: forward-rex.mjs SSH_ALIAS LOCAL_SOCKET [REMOTE_SOCKET]");
    const child = spawn("ssh", forwardArgs(host, local, remote), { stdio: "inherit" });
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(signal, () => child.kill(signal));
    child.on("error", () => { console.error("Failed to launch OpenSSH"); process.exitCode = 1; });
    child.on("exit", code => { process.exitCode = code ?? 1; });
  } catch {
    console.error("Could not start Rex forwarding. Check the SSH alias, trusted host key, private directory and socket paths.");
    process.exitCode = 1;
  }
}
