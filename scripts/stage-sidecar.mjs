#!/usr/bin/env node
// Stage the release sidecar runtime: bundled node binary (externalBin) plus
// sidecar sources and their production dependency closure as Tauri resources.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcTauri = path.join(root, 'src-tauri');
const stage = path.join(srcTauri, 'sidecar-runtime');

const triples = {
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
};
const triple = triples[`${process.platform}-${process.arch}`];
if (!triple) throw new Error(`unsupported platform: ${process.platform}-${process.arch}`);

// 1. Bundled node runtime (Tauri externalBin).
const binDir = path.join(srcTauri, 'binaries');
fs.mkdirSync(binDir, { recursive: true });
const nodeBin = path.join(binDir, `sparkelstudy-node-${triple}`);
fs.copyFileSync(process.execPath, nodeBin);
fs.chmodSync(nodeBin, 0o755);

// 2. Sidecar sources.
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
const stageItems = ['server.mjs', 'external.mjs', 'host', 'pi-adapter', 'skills'];
for (const item of stageItems) {
  fs.cpSync(path.join(root, 'sidecar', item), path.join(stage, item), { recursive: true });
}

// 2b. Validate required files, relative import closure, and staged module syntax.
const requiredStaged = [
  'server.mjs',
  'external.mjs',
  'host/index.mjs',
  'host/panels.mjs',
  'host/panel-template.mjs',
  'host/resources.mjs',
  'pi-adapter/index.mjs',
  'skills/sparkelstudy/SKILL.md',
];
for (const rel of requiredStaged) {
  if (!fs.existsSync(path.join(stage, rel))) {
    throw new Error(`staged sidecar runtime missing required file: ${rel}`);
  }
}

function stagedModules(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...stagedModules(full));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}
const importRe = /(?:from\s*|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"]+)\1/g;
for (const file of stagedModules(stage)) {
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(importRe)) {
    const target = path.resolve(path.dirname(file), match[2]);
    if (!target.startsWith(stage + path.sep)) {
      throw new Error(`relative import escapes staged sidecar: ${match[2]} in ${path.relative(stage, file)}`);
    }
    if (!fs.existsSync(target)) {
      throw new Error(`staged sidecar import missing: ${match[2]} in ${path.relative(stage, file)}`);
    }
  }
}

for (const rel of ['server.mjs', 'external.mjs', 'host/index.mjs', 'pi-adapter/index.mjs']) {
  const check = spawnSync(process.execPath, ['--check', path.join(stage, rel)], { encoding: 'utf8' });
  if (check.status !== 0) {
    throw new Error(`staged syntax check failed for ${rel}: ${(check.stderr || check.stdout || '').trim().slice(0, 400)}`);
  }
}

// 3. Production node_modules closure needed by the sidecar.
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const pkgs = lock.packages;

function resolveFrom(from, name) {
  let base = from;
  for (;;) {
    const cand = path.posix.join(base, 'node_modules', name).replace(/^\/+/, '');
    if (pkgs[cand]) return cand;
    if (!base) break;
    const idx = base.lastIndexOf('node_modules/');
    if (idx < 0) break;
    base = base.slice(0, idx).replace(/\/$/, '');
  }
  const top = `node_modules/${name}`;
  return pkgs[top] ? top : null;
}

const seen = new Set();
function walk(key, optional = false) {
  if (seen.has(key)) return;
  const p = pkgs[key];
  if (!p) return;
  if (!fs.existsSync(path.join(root, key))) {
    if (optional) return;
    throw new Error(`node_modules entry not installed: ${key}`);
  }
  seen.add(key);
  for (const dep of Object.keys(p.dependencies ?? {})) {
    const found = resolveFrom(key, dep);
    if (!found) throw new Error(`missing lock entry for ${dep} required by ${key}`);
    walk(found);
  }
  for (const dep of Object.keys(p.optionalDependencies ?? {})) {
    const found = resolveFrom(key, dep);
    if (found) walk(found, true);
  }
  for (const dep of Object.keys(p.peerDependencies ?? {})) {
    if (p.peerDependenciesMeta?.[dep]?.optional) continue;
    const found = resolveFrom(key, dep);
    if (found) walk(found, true);
  }
}

const roots = [
  '@earendil-works/pi-ai',
  '@earendil-works/pi-durable',
  '@earendil-works/pi-agent-core',
  '@earendil-works/chord',
  'pdfjs-dist',
];
for (const name of roots) {
  const key = `node_modules/${name}`;
  if (!pkgs[key]) throw new Error(`missing sidecar dependency in lockfile: ${name}`);
  walk(key);
}

for (const key of seen) {
  const src = path.join(root, key);
  const dest = path.join(stage, key);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}

console.log(
  `[stage-sidecar] node=${nodeBin} packages=${seen.size} sidecar=${stage}`,
);
