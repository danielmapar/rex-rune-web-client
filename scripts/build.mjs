#!/usr/bin/env node
// Reproducible atomic dist builder for rex-rune-web-client.
// Compiles rex-rune-wasm (wasm32-unknown-unknown +simd128), stages clean ESM & CSS,
// verifies SHA-256 read-back inside staging BEFORE touching dist/, then swaps atomically
// with rollback protection so a rename failure can never leave dist/ missing.

import { CLIENT_VERSION, DEPLOYMENT_FILES } from "../web/src/updates.js";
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

const filesToCopy = DEPLOYMENT_FILES.map(name => [
  name === "rex_rune_wasm.wasm" ? WASM_SRC : path.join(ROOT, "web/src", name), name,
]);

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

  function moduleSource(src, rel) {
    const text = fs.readFileSync(src, "utf8");
    if (rel !== "renderer-webgl2.js") return text;
    // esbuild treats the two embedded GLSL shaders as opaque strings.
    // Keep uniform names (also used by JS), and give internal varyings
    // the same short names across the linked vertex and fragment stages.
    const symbols = new Map();
    function shortName(name) {
      if (!symbols.has(name)) symbols.set(name, "rr" + symbols.size);
      return symbols.get(name);
    }
    return text.replace(/`#version 300 es[^`]*`/g, shader =>
      shader.split("\n").map(line => line.split("//", 1)[0].trim()).join("\n")
        .replace(/\b(?:v[A-Z]\w*|is[A-Z]\w*|encodedColor|resolveColor|styleBits|drawable)\b/g, shortName));
  }

  for (const [src, rel] of filesToCopy) {
    const dst = path.join(STAGING, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    // Parse each module independently to preserve the public ESM entry points.
    const buf = rel.endsWith(".wasm") ? fs.readFileSync(src) : Buffer.from(
      transformSync(moduleSource(src, rel), {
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
