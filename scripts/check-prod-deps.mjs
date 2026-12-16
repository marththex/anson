#!/usr/bin/env node
// Fails when browser-only or native-ML packages are present in node_modules after
// `npm ci --omit=dev` (design 1, 17.4; decision D2-M5). Vite bundles those packages, so the
// production image must not ship them.
//
// Usage: node scripts/check-prod-deps.mjs [project-dir]   (default: current directory)

import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const BANNED_EXACT = new Set([
  'onnxruntime-node',
  'onnxruntime-web',
  'sharp',
  'react',
  'react-dom',
  'react-router',
  'markdown-it',
  'dompurify',
  'd3',
]);
const BANNED_PREFIXES = ['@huggingface/', '@dnd-kit/', '@tanstack/', 'd3-'];

function isBanned(name) {
  return BANNED_EXACT.has(name) || BANNED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function subdirs(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() || entry.isSymbolicLink(),
  );
}

// Lists every package directory in a node_modules folder, scoped packages included, then
// recurses into each package's own nested node_modules.
function packagesIn(nodeModules, found) {
  for (const entry of subdirs(nodeModules)) {
    if (entry.name.startsWith('.')) continue;
    if (entry.name.startsWith('@')) {
      for (const scoped of subdirs(join(nodeModules, entry.name))) {
        visit(join(nodeModules, entry.name, scoped.name), `${entry.name}/${scoped.name}`, found);
      }
    } else {
      visit(join(nodeModules, entry.name), entry.name, found);
    }
  }
}

function visit(dir, name, found) {
  found.push({ name, dir });
  const nested = join(dir, 'node_modules');
  if (existsSync(nested)) packagesIn(nested, found);
}

const root = resolve(process.argv[2] ?? '.');
const nodeModules = join(root, 'node_modules');
if (!existsSync(nodeModules)) {
  console.error(`check-prod-deps: no node_modules in ${root}. Run "npm ci --omit=dev" first.`);
  process.exit(2);
}

const packages = [];
packagesIn(nodeModules, packages);
const offenders = packages.filter((pkg) => isBanned(pkg.name));

if (offenders.length > 0) {
  for (const { name, dir } of offenders) {
    console.error(`check-prod-deps: forbidden production package ${name} (${dir})`);
  }
  console.error('check-prod-deps: move browser-only packages to devDependencies.');
  process.exit(1);
}
console.log(`check-prod-deps: ${packages.length} installed packages, none forbidden`);
