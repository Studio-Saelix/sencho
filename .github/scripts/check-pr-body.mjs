#!/usr/bin/env node
// Check that a pull request body carries every template heading, as its own
// line and in the template's order. Extra sections and checklist items are
// ignored. Usage: node .github/scripts/check-pr-body.mjs <body-file>
import { readFileSync } from 'node:fs';

const HEADINGS = [
  'ELI5',
  'What Changed',
  'Why',
  'Linked Issue',
  'Visual Proof',
  'Testing',
  'Performance',
  'Risk',
  'Checklist',
];

const path = process.argv[2] ?? process.env.PR_BODY_FILE;
if (!path) {
  console.error('usage: check-pr-body.mjs <body-file>');
  process.exit(2);
}

let body;
try {
  body = readFileSync(path, 'utf8');
} catch (error) {
  console.error(`cannot read the pull request body from ${path}: ${error.message}`);
  process.exit(2);
}

const lines = body.split(/\r?\n/);
let cursor = 0;
const problems = [];

for (const heading of HEADINGS) {
  const wanted = `## ${heading}`;
  const at = lines.findIndex(
    (line, index) => index >= cursor && line.trimEnd() === wanted,
  );
  if (at === -1) {
    const present = lines.some((line) => line.trimEnd() === wanted);
    problems.push(present ? `out of order ${wanted}` : `missing ${wanted}`);
  } else {
    cursor = at + 1;
  }
}

if (problems.length > 0) {
  console.error(
    `PR body headings: ${problems.join('; ')}. ` +
      'Copy .github/PULL_REQUEST_TEMPLATE.md and fill every section.',
  );
  process.exit(1);
}
