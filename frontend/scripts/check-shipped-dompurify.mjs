#!/usr/bin/env node
// Assert the built bundles carry the dompurify version installed in
// node_modules. monaco-editor vendors its own DOMPurify copy, so before the
// Vite alias in monacoDompurifyAlias.ts the bundle shipped that copy while
// npm audit and the override read the installed package. This runs after
// `vite build` and fails the build when the two disagree.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const installed = JSON.parse(
  readFileSync(path.join(root, 'node_modules/dompurify/package.json'), 'utf8'),
).version;

const assetsDir = path.join(root, 'dist/assets');
const bundles = readdirSync(assetsDir).filter((file) => file.endsWith('.js'));

// The Trusted Types warning is a stable string in DOMPurify's own source, so
// it identifies which bundle holds the sanitizer without depending on chunk
// names or on the minifier keeping the DOMPurify identifier.
const DOMPURIFY_MARKER = 'DOMPurify and Trusted Types';
const VERSION_ASSIGNMENT = /\.version\s*=\s*[`'"]([0-9]+\.[0-9]+\.[0-9]+)[`'"]/g;

const shipped = new Map();
for (const file of bundles) {
  const source = readFileSync(path.join(assetsDir, file), 'utf8');
  if (!source.includes(DOMPURIFY_MARKER)) continue;
  for (const match of source.matchAll(VERSION_ASSIGNMENT)) {
    shipped.set(match[1], file);
  }
}

if (shipped.size === 0) {
  console.error('dompurify check: no DOMPurify version was found in dist/assets.');
  process.exit(1);
}

const unexpected = [...shipped].filter(([version]) => version !== installed);
if (unexpected.length > 0) {
  const detail = unexpected.map(([version, file]) => `${version} in ${file}`).join(', ');
  console.error(
    `dompurify check: the bundle ships ${detail}, but node_modules/dompurify is ${installed}. ` +
      'Check that monacoDompurifyAlias.ts still redirects the monaco vendored copy.',
  );
  process.exit(1);
}

console.log(`dompurify check: bundle and node_modules both ship ${installed}.`);
