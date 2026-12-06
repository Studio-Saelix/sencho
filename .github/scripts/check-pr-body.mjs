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

// The Visual Proof section must carry an attachment or the explicit fallback.
// A sentence describing a screenshot tells a reviewer nothing they can check.
const visualProofAt = lines.findIndex(
  (line) => line.trimEnd() === '## Visual Proof',
);
const visualProofLines = [];
for (let index = visualProofAt + 1; index < lines.length; index += 1) {
  if (lines[index].trimEnd().startsWith('## ')) break;
  visualProofLines.push(lines[index]);
}
const visualProof = stripHtmlComments(visualProofLines.join('\n'));

// Remove every complete comment and drop an orphan opener through the end of
// the section. Removing only complete comments with a regex leaves a stray
// `<!--` behind, which can hide or inject proof in the text that gets tested.
function stripHtmlComments(text) {
  const open = '<!--';
  const close = '-->';
  let stripped = '';
  let index = 0;
  for (;;) {
    const openAt = text.indexOf(open, index);
    if (openAt === -1) return stripped + text.slice(index);
    stripped += text.slice(index, openAt);
    const closeAt = text.indexOf(close, openAt + open.length);
    if (closeAt === -1) return stripped;
    index = closeAt + close.length;
  }
}

const proofPatterns = [
  /!\[[^\]]*\]\([^)]*\)/,
  /<img/i,
  /user-attachments|user-images\.githubusercontent\.com/i,
  /https?:\/\/\S+\.(?:png|jpe?g|gif|webp|mp4|webm|mov)(?=[\s)]|$)/im,
  /(?:youtube\.com|youtu\.be|loom\.com|vimeo\.com)/i,
  /^No visual proof/im,
];

if (!proofPatterns.some((pattern) => pattern.test(visualProof))) {
  console.error(
    'Visual Proof must attach a screenshot or video, or say "No visual proof" ' +
      'with a one-line reason. A description of an image is not proof.',
  );
  process.exit(1);
}
