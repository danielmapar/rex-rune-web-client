import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { filterTargets, GatewayRexTransport, MockRexTransport, CLIENT_VERSION } from "../../dist/rex-rune-client.js";
import { isUpgrade } from "../../dist/updates.js";
import { forwardArgs, statusSocket } from "../../scripts/forward-rex.mjs";

test("relay filter excludes only the exact tag before target selection", () => {
  const targets = [
    { id: "relay", Tags: ["other", "tag:mullvad-exit-node"] },
    { id: "other-relay", tags: ["tag:mullvad-exit-node"] },
    { id: "personal", ExitNodeOption: true, Tags: ["tag:mullvad-exit-node-2"] },
    { id: "none", Tags: null }, { id: "untagged" }, null,
  ];
  assert.deepEqual(filterTargets(targets).map(t => t.id), ["personal", "none", "untagged"]);
  assert.deepEqual(filterTargets(undefined), []);
});

test("slot connections share endpoints and isolate RPC and subscription state", () => {
  const t = new GatewayRexTransport({ targetsUrl: "/targets", wsBaseUrl: "/gateway" });
  const peer = t.fork();
  assert.deepEqual([peer.targetsUrl, peer.wsBaseUrl], [t.targetsUrl, t.wsBaseUrl]);
  assert.notEqual(t.pending, peer.pending);
  assert.notEqual(t.handlers, peer.handlers);
  const mock = new MockRexTransport();
  assert.notEqual(mock.subscribed, mock.fork().subscribed);
});

test("web deployment checks compare numeric versions", () => {
  assert.equal(isUpgrade("0.10.0", "0.9.9"), true);
  assert.equal(isUpgrade("0.9.9", "1.0.0"), false);
  assert.equal(isUpgrade(CLIENT_VERSION), false);
});

test("Rex-only SSH gateway uses primary Unix listener, no autostart, shell or remote keepalive command", t => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "rex-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const local = path.join(dir, "gateway.sock");
  const args = forwardArgs("rex-gateway", local, undefined, (cmd, args) => {
    assert.equal(cmd, "ssh");
    assert.deepEqual(args.slice(-2), ["rex-gateway", "rex server status --json --autostart=false"]);
    return "banner\n" + JSON.stringify({
      endpoint: "unix:///fallback.sock",
      listeners: [{ primary: true, transport: "unix", addresses: ["/run/rex/server.sock"] }],
    });
  });
  assert.ok(args.includes("-N") && args.includes("-oStrictHostKeyChecking=yes"));
  assert.deepEqual(args.slice(-3), ["-L", local + ":/run/rex/server.sock", "rex-gateway"]);
  assert.equal(statusSocket('{"endpoint":"unix:///run/rex.sock"}'), "/run/rex.sock");
  assert.deepEqual(forwardArgs("rex-gateway", local, "/run/rex/server.sock", () => assert.fail("explicit socket")), args);
  for (const bad of ["tcp://remote", "unix://relative", "unix:///tmp/x:123", "unix:///a/%h", "unix:///tmp/../foo"]) {
    assert.throws(() => statusSocket(JSON.stringify({ endpoint: bad })));
  }
  assert.throws(() => forwardArgs("-oBad", local, "/run/rex.sock"));
  fs.chmodSync(dir, 0o755);
  assert.throws(() => forwardArgs("host", local, "/run/rex.sock"));
});

test("deployment checks reject other origins, redirects and malformed manifests", async t => {
  const { deployedVersion } = await import("../../dist/updates.js");
  const oldLocation = globalThis.location;
  globalThis.location = new URL("https://example.org/terminal");
  t.after(() => {
    if (oldLocation === undefined) delete globalThis.location;
    else globalThis.location = oldLocation;
  });
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    if (url.pathname === "/redirect") throw new TypeError("redirect");
    return Response.json({ package: "another-product", version: "999.0.0" });
  });
  await assert.rejects(deployedVersion("//example.net/anything"), /same-origin/);
  assert.equal(fetch.mock.calls.length, 0);
  await assert.rejects(deployedVersion("/redirect"), /redirect/);
  await assert.rejects(deployedVersion("/manifest.json"), /Invalid deployment/);
});

test("closing a mock slot cancels its queued handshake and output", async () => {
  const t = new MockRexTransport();
  t.setHandlers({ onReady: () => assert.fail("late ready"), onOutput: () => assert.fail("late output") });
  t.connect("workstation");
  t.subscribe("session:workstation-1", ["block:workstation-1"]);
  t.disconnect();
  await Promise.resolve();
});

test("gateway probes only allowed non-relay entries and publishes no private transport data", async () => {
  const { discoverTargets } = await import("../../scripts/gateway-targets.mjs");
  const probed = [];
  const result = await discoverTargets([
    { id: "personal", ExitNodeOption: true, socket: "/private/host.sock" },
    { id: "relay", tags: ["tag:mullvad-exit-node"] }, { id: "other", label: "Offline" },
  ], async t => {
    probed.push(t.id);
    if (t.id === "other") throw new Error("offline");
    return true;
  });
  assert.deepEqual(probed, ["personal", "other"]);
  assert.deepEqual(result, [
    { id: "personal", label: "personal", available: true }, { id: "other", label: "Offline", available: false },
  ]);
});

test("a mixed deployment cannot offer a reload and paths in the manifest cannot trigger requests", async t => {
  const { deployedVersion } = await import("../../dist/updates.js");
  const oldLocation = globalThis.location;
  globalThis.location = new URL("https://example.org/terminal");
  t.after(() => {
    if (oldLocation === undefined) delete globalThis.location;
    else globalThis.location = oldLocation;
  });
  const dir = new URL("../../dist/", import.meta.url);
  const manifest = JSON.parse(fs.readFileSync(new URL("manifest.json", dir)));
  manifest.version = "999.0.0";
  const paths = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(opts.redirect, "error");
    paths.push(url.pathname);
    if (url.pathname === "/assets/manifest.json") return Response.json(manifest);
    assert.equal(opts.cache, "reload");
    return new Response(fs.readFileSync(new URL(url.pathname.slice("/assets/".length), dir)));
  });
  assert.equal(await deployedVersion("/assets/manifest.json"), manifest.version);
  assert.equal(paths.length, 1 + Object.keys(manifest.files).length);
  manifest.files["ui/slots.js"].sha256 = "0".repeat(64);
  await assert.rejects(deployedVersion("/assets/manifest.json"), /digest mismatch/);
  manifest.files["../unexpected"] = manifest.files["updates.js"];
  await assert.rejects(deployedVersion("/assets/manifest.json"), /Unexpected deployment file/);
  assert.ok(paths.every(name => name.startsWith("/assets/")));
});

test("gateway probe cache coalesces calls and respects inventory changes", async () => {
  const { createTargetDiscovery } = await import("../../scripts/gateway-targets.mjs");
  let probes = 0;
  const discover = createTargetDiscovery(async () => { probes++; return true; });
  const first = { id: "one" };
  await Promise.all([discover([first]), discover([first])]);
  await discover([first]);
  assert.equal(probes, 1);
  assert.deepEqual(await discover([]), []);
  await discover([{ ...first }]);
  assert.equal(probes, 2);
  assert.throws(() => createTargetDiscovery(() => true, -1));
});

test("gateway timeouts abort hung probes, bound concurrency and allow recovery after expiry", async () => {
  const { createTargetDiscovery } = await import("../../scripts/gateway-targets.mjs");
  const targets = Array.from({ length: 8 }, (_, i) => ({ id: String(i) }));
  let active = 0, peak = 0, aborted = 0, failed = true;
  const discover = createTargetDiscovery(async (target, signal) => {
    if (!failed) return true;
    if (target.id === "1") throw new Error("unavailable");
    peak = Math.max(peak, ++active);
    signal.addEventListener("abort", () => { active--; aborted++; }, { once: true });
    return new Promise(() => {});
  }, 0, 20);
  const offline = await discover(targets);
  assert.equal(aborted, 7);
  assert.equal(peak, 4);
  assert.ok(offline.every(t => !t.available));
  failed = false;
  assert.ok((await discover(targets)).every(t => t.available));
  assert.throws(() => createTargetDiscovery(() => true, 0, Infinity));
});
