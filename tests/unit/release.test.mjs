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
    return new Response(fs.readFileSync(new URL(url.pathname.slice("/assets/".length).replace("added.js", "updates.js"), dir)));
  });
  assert.equal(await deployedVersion("/assets/manifest.json"), manifest.version);
  assert.equal(paths.length, 1 + Object.keys(manifest.files).length);
  await Promise.all([deployedVersion("/assets/manifest.json"), deployedVersion("/assets/manifest.json")]);
  assert.equal(paths.length, 1 + Object.keys(manifest.files).length);
  delete manifest.files["ui/slots.js"];
  manifest.files["added.js"] = manifest.files["updates.js"];
  await Promise.all([1, 2].map(() => deployedVersion("/assets/manifest.json", { fresh: true })));
  assert.equal(paths.length, 2 * (1 + Object.keys(manifest.files).length));
  manifest.files["added.js"].sha256 = "0".repeat(64);
  await assert.rejects(deployedVersion("/assets/manifest.json", { fresh: true }), /digest mismatch/);
  manifest.files["../unexpected"] = manifest.files["updates.js"];
  await assert.rejects(deployedVersion("/assets/manifest.json", { fresh: true }), /Unexpected deployment file/);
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
    return new Promise(resolve => signal.addEventListener("abort", () => { active--; aborted++; resolve(false); }, { once: true }));
  }, 0, 20);
  const offline = await discover(targets);
  assert.equal(aborted, 4);
  assert.equal(peak, 4);
  assert.ok(offline.every(t => !t.available));
  failed = false;
  assert.ok((await discover(targets)).every(t => t.available));
  assert.throws(() => createTargetDiscovery(() => true, 0, Infinity));
});

test("cloned inventories share only versioned probes within one scope", async () => {
  const { createTargetDiscovery } = await import("../../scripts/gateway-targets.mjs");
  const inventory = Array.from({ length: 40 }, (_, i) => ({ id: String(i), endpointVersion: 1 }));
  let calls = 0;
  const discover = createTargetDiscovery(async () => { calls++; return true; });
  const results = await Promise.all([discover(inventory), discover(structuredClone(inventory))]);
  assert.ok(results.flat().every(t => t.available));
  assert.equal(calls, 40);
  inventory[0].endpointVersion++;
  await discover(structuredClone(inventory));
  assert.equal(calls, 41);
  const other = createTargetDiscovery(() => false);
  assert.equal((await other(inventory))[0].available, false);
});

test("a whole inventory has one deadline even when probes ignore abort", async () => {
  const { createTargetDiscovery } = await import("../../scripts/gateway-targets.mjs");
  const inventory = Array.from({ length: 40 }, (_, i) => ({ id: String(i), endpointVersion: 1 }));
  let calls = 0;
  const discover = createTargetDiscovery(() => {
    calls++;
    return new Promise(() => {});
  }, 0, 40);
  const start = performance.now();
  const results = await Promise.all([discover(inventory), discover(structuredClone(inventory)), discover([{ id: "other" }])]);
  assert.equal(results.flat().length, 81);
  assert.ok(results.flat().every(t => !t.available));
  assert.ok(performance.now() - start < 300);
  await discover([{ id: "other" }]);
  assert.equal(calls, 4);
  assert.equal(discover.stalled, 4);
  discover.reset();
  assert.equal(discover.stalled, 0);
});

test("saturated discovery waits fairly and a supervisor can replace stopped workers", async () => {
  const { createTargetDiscovery } = await import("../../scripts/gateway-targets.mjs");
  let hangs = false;
  const discover = createTargetDiscovery(() => new Promise(resolve => {
    if (!hangs) setTimeout(resolve, 15, true);
  }), 0, 250);
  const inventory = [1,2,3,4].map(id => ({ id: String(id) }));
  const rows = await Promise.all([discover(inventory), discover([{ id: "next" }])]);
  assert.ok(rows.flat().every(row => row.available));
  hangs = true;
  const waiting = discover(inventory);
  await Promise.resolve();
  discover.reset();
  assert.ok((await waiting).every(row => !row.available));
  hangs = false;
  assert.ok((await discover(inventory)).every(row => row.available));
});

test("an early timer cannot abort a probe or start a replacement before the common deadline", async t => {
  const { createTargetDiscovery } = await import("../../scripts/gateway-targets.mjs");
  let now = 0, started = 0, aborted = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => now);
  const discover = createTargetDiscovery((_, signal) => new Promise(resolve => {
    started++;
    signal.addEventListener("abort", () => { aborted++; resolve(false); });
  }), 0, 20);
  const result = discover(Array.from({ length: 8 }, (_, i) => ({ id: String(i) })));
  await Promise.resolve();
  now = 19.9;
  t.mock.timers.tick(20);
  assert.equal(aborted, 0);
  now = 20;
  t.mock.timers.tick(1);
  assert.ok((await result).every(item => !item.available));
  assert.equal(aborted, 4);
  assert.equal(started, 4);
});

test("reset stops workers from probing the remainder of the old inventory", async () => {
  const { createTargetDiscovery } = await import("../../scripts/gateway-targets.mjs");
  let calls = 0;
  const discover = createTargetDiscovery(() => {
    calls++;
    return new Promise(() => {});
  }, 0, 50);
  const result = discover(Array.from({ length: 12 }, (_, i) => ({ id: String(i) })));
  await Promise.resolve();
  discover.reset();
  assert.ok((await result).every(item => !item.available));
  assert.equal(calls, 4);
});

test("later callers retry an expired shared probe within their own deadline", async t => {
  const { createTargetDiscovery } = await import("../../scripts/gateway-targets.mjs");
  let now = 0, calls = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => now);
  const discover = createTargetDiscovery((_, signal) => {
    if (++calls > 1) return true;
    return new Promise(resolve => signal.addEventListener("abort", () => resolve(false)));
  }, 0, 40);
  const inventory = [{ id: "host" }];
  const older = discover(inventory);
  await Promise.resolve();
  now = 25;
  const newer = discover(inventory);
  now = 40;
  t.mock.timers.tick(40);
  assert.equal((await older)[0].available, false);
  assert.equal((await newer)[0].available, true);
  assert.equal(calls, 2);
});

test("an older inventory stops waiting for a later owner's shared probe at its own deadline", async t => {
  const { createTargetDiscovery } = await import("../../scripts/gateway-targets.mjs");
  let now = 0, aborted = false;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => now);
  const start = Promise.withResolvers(), finish = Promise.withResolvers(), slow = Promise.withResolvers();
  const discover = createTargetDiscovery(({ id }, signal) => {
    if (id !== "shared") return slow.promise;
    signal.addEventListener("abort", () => { aborted = true; });
    start.resolve();
    return finish.promise;
  }, 0, 100);
  const shared = { id: "shared" };
  const older = discover([...[1, 2, 3, 4].map(i => ({ id: String(i) })), shared]);
  now = 30;
  t.mock.timers.tick(30);
  const newer = discover([shared]);
  now = 60;
  t.mock.timers.tick(30);
  slow.resolve(true);
  await start.promise;
  await new Promise(resolve => setImmediate(resolve));
  now = 100;
  t.mock.timers.tick(40);
  assert.equal((await older).at(-1).available, false);
  assert.equal(aborted, false);
  now = 110;
  finish.resolve(true);
  assert.equal((await newer)[0].available, true);
});

test("a result at deadline is never cached and a later observer gets a fresh probe", async t => {
  const { createTargetDiscovery } = await import("../../scripts/gateway-targets.mjs");
  let now = 0, calls = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => now);
  const first = Promise.withResolvers();
  const discover = createTargetDiscovery(() => ++calls === 1 ? first.promise : true, 500, 50);
  const inventory = [{ id: "late" }];
  const older = discover(inventory);
  await Promise.resolve();
  now = 20;
  const newer = discover(inventory);
  now = 50;
  first.resolve(true);
  assert.equal((await older)[0].available, false);
  assert.equal((await newer)[0].available, true);
  assert.equal((await discover(inventory))[0].available, true);
  assert.equal(calls, 2);
});

test("an early joined timer does not release the worker to start another probe", async t => {
  const { createTargetDiscovery } = await import("../../scripts/gateway-targets.mjs");
  let now = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => now);
  const started = [], first = Promise.withResolvers(), shared = Promise.withResolvers();
  let extraRead = false;
  const discover = createTargetDiscovery(({ id }) => {
    started.push(id);
    if (id === "first") return first.promise;
    if (id === "shared") return shared.promise;
    return new Promise(() => {});
  }, 0, 100);
  const target = { id: "shared" };
  const older = discover([{ id: "first" }, { id: "a" }, { id: "b" }, { id: "c" }, target, { id: "extra", get endpointVersion() { extraRead = true; return 1; } }]);
  now = 20;
  t.mock.timers.tick(20);
  const newer = discover([target]);
  first.resolve(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(started.includes("shared"));
  now = 99.9;
  t.mock.timers.tick(80);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(discover.stalled, 0);
  now = 100;
  t.mock.timers.tick(1);
  await older;
  shared.resolve(true);
  assert.ok((await newer)[0].available);
  assert.ok(!extraRead);
  assert.ok(!started.includes("extra"));
  discover.reset();
});

test("a queued probe that expires before its timer fires lets a later caller retry", async t => {
  const { createTargetDiscovery } = await import("../../scripts/gateway-targets.mjs");
  let now = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => now);
  const busy = Promise.withResolvers();
  const discover = createTargetDiscovery(({ id }) => id === "shared" || busy.promise, 500, 100);
  const slots = discover([1,2,3,4].map(id => ({ id: String(id) })));
  const inventory = [{ id: "shared" }];
  const earlier = discover(inventory);
  await Promise.resolve();
  now = 30;
  const later = discover(inventory);
  now = 100;
  busy.resolve(true);
  await slots;
  assert.equal((await earlier)[0].available, false);
  assert.equal((await later)[0].available, true);
});
