#!/usr/bin/env node
// The backend tsconfig includes src/__tests__ so the build type-checks the test
// sources. That also emits compiled copies under dist/__tests__. The runtime
// image does not need them, so drop that tree after the build and fail if any
// compiled test file survives somewhere else in dist/.
// Invoked automatically by the postbuild npm hook.

const fs = require('fs');
const path = require('path');

const distDir = path.resolve(__dirname, '..', 'dist');

if (!fs.existsSync(distDir)) {
  console.error('[prune-dist-tests] dist/ is missing; run the TypeScript build first');
  process.exit(1);
}

function countFiles(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      count += countFiles(path.join(dir, entry.name));
    } else {
      count += 1;
    }
  }
  return count;
}

function removeTestDirs(dir) {
  let files = 0;
  let dirs = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    if (entry.name === '__tests__') {
      files += countFiles(full);
      dirs += 1;
      fs.rmSync(full, { recursive: true, force: true });
    } else {
      const nested = removeTestDirs(full);
      files += nested.files;
      dirs += nested.dirs;
    }
  }
  return { files, dirs };
}

function findCompiledTests(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...findCompiledTests(full));
    } else if (entry.name.includes('.test.') || entry.name.includes('.spec.')) {
      found.push(path.relative(distDir, full));
    }
  }
  return found;
}

const removed = removeTestDirs(distDir);
if (removed.dirs > 0) {
  console.log(
    `[prune-dist-tests] Removed ${removed.files} compiled test files from ${removed.dirs} __tests__ directories`
  );
}

const survivors = findCompiledTests(distDir);
if (survivors.length > 0) {
  console.error('[prune-dist-tests] Compiled test files remain outside dist/__tests__:');
  for (const file of survivors) {
    console.error(`  ${file}`);
  }
  process.exit(1);
}
