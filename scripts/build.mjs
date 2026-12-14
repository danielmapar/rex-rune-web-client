#!/usr/bin/env node
// Reproducible atomic dist builder for rex-rune-web-client.
// Compiles rex-rune-wasm (wasm32-unknown-unknown +simd128), stages clean ESM & CSS,
// verifies SHA-256 read-back inside staging BEFORE touching dist/, then swaps atomically
// with rollback protection so a rename failure can never leave dist/ missing.

import { CLIENT_VERSION } from "../web/src/updates.js";
import { transformSync } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
const STAGING = path.join(ROOT, `.dist-staging-${process.pid}`);
const BACKUP = path.join(ROOT, `.dist-prev-${process.pid}`);
const WASM_SRC = path.join(ROOT, "target/wasm32-unknown-unknown/release/rex_rune_wasm.wasm");

const env = { ...process.env, PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH || ""}` };
execFileSync("cargo", ["build", "--target", "wasm32-unknown-unknown", "--release", "-p", "rex-rune-wasm"], {
  cwd: ROOT,
  env,
  stdio: "inherit",
});

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

if (pkg.version !== CLIENT_VERSION) throw new Error("Web client version mismatch");

const filesToCopy = [
  [path.join(ROOT, "web/src/updates.js"), "updates.js"],
  [WASM_SRC, "rex_rune_wasm.wasm"],
  [path.join(ROOT, "web/src/wasm-bridge.js"), "wasm-bridge.js"],
  [path.join(ROOT, "web/src/renderer-webgl2.js"), "renderer-webgl2.js"],
  [path.join(ROOT, "web/src/renderer-canvas2d.js"), "renderer-canvas2d.js"],
  [path.join(ROOT, "web/src/rex-schema.js"), "rex-schema.js"],
  [path.join(ROOT, "web/src/protocol.js"), "protocol.js"],
  [path.join(ROOT, "web/src/transport.js"), "transport.js"],
  [path.join(ROOT, "web/src/themes.js"), "themes.js"],
  [path.join(ROOT, "web/src/keymap.js"), "keymap.js"],
  [path.join(ROOT, "web/src/rex-rune-client.js"), "rex-rune-client.js"],
  [path.join(ROOT, "web/src/rex-rune.css"), "rex-rune.css"],
  [path.join(ROOT, "web/src/ui/dom.js"), "ui/dom.js"],
  [path.join(ROOT, "web/src/ui/context-menu.js"), "ui/context-menu.js"],
  [path.join(ROOT, "web/src/ui/palette.js"), "ui/palette.js"],
  [path.join(ROOT, "web/src/ui/activity.js"), "ui/activity.js"],
  [path.join(ROOT, "web/src/ui/modals.js"), "ui/modals.js"],
  [path.join(ROOT, "web/src/ui/keybar.js"), "ui/keybar.js"],
  [path.join(ROOT, "web/src/ui/terminal-input.js"), "ui/terminal-input.js"],
  [path.join(ROOT, "web/src/ui/slots.js"), "ui/slots.js"],
  [path.join(ROOT, "web/src/ui/workspace.js"), "ui/workspace.js"],
];

const manifest = {
  package: pkg.name,
  version: pkg.version,
  license: pkg.license,
  files: {},
};

let movedOld = false;
try {
  fs.rmSync(STAGING, { recursive: true, force: true });
  fs.rmSync(BACKUP, { recursive: true, force: true });
  fs.mkdirSync(path.join(STAGING, "ui"), { recursive: true });

  for (const [src, rel] of filesToCopy) {
    const dst = path.join(STAGING, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    // Parse each module independently to preserve the public ESM entry points.
    const buf = rel.endsWith(".wasm") ? fs.readFileSync(src) : Buffer.from(
      transformSync(fs.readFileSync(src, "utf8"), {
        loader: rel.endsWith(".css") ? "css" : "js",
        minify: true,
        target: ["safari16", "es2022"],
        charset: "utf8",
      }).code,
    );
    fs.writeFileSync(dst, buf);
    manifest.files[rel] = {
      bytes: buf.byteLength,
      sha256: createHash("sha256").update(buf).digest("hex"),
    };
  }
  fs.writeFileSync(path.join(STAGING, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  // Independent read-back SHA-256 verification inside STAGING BEFORE touching dist/!
  const stagedManifest = JSON.parse(fs.readFileSync(path.join(STAGING, "manifest.json"), "utf8"));
  for (const [rel, meta] of Object.entries(stagedManifest.files)) {
    const actual = fs.readFileSync(path.join(STAGING, rel));
    const digest = createHash("sha256").update(actual).digest("hex");
    if (actual.byteLength !== meta.bytes || digest !== meta.sha256) {
      throw new Error(`Staging SHA-256 verification failed for ${rel}`);
    }
  }

  if (fs.existsSync(DIST)) {
    fs.renameSync(DIST, BACKUP);
    movedOld = true;
  }
  fs.renameSync(STAGING, DIST);
  if (movedOld) fs.rmSync(BACKUP, { recursive: true, force: true });
} catch (err) {
  if (movedOld && !fs.existsSync(DIST) && fs.existsSync(BACKUP)) {
    try { fs.renameSync(BACKUP, DIST); } catch {}
  }
  fs.rmSync(STAGING, { recursive: true, force: true });
  throw err;
}

console.log(`Built & SHA-256 verified dist/ (${Object.keys(manifest.files).length} artifacts).`);
