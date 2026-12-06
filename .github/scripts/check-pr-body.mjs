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

// Every pattern must recognize a link or an attachment, not a word that
// happens to appear in prose. A bare host name is not evidence.
const proofPatterns = [
  // Markdown image with a URL or path target, not a sentence.
  /!\[[^\]]*\]\(\s*<?(?:https?:\/\/|\/|\.{1,2}\/)[^)\s>]+/,
  // HTML image with a URL, root-relative path, or inline image source.
  /<img\b[^>]*\bsrc\s*=\s*["']?(?:https?:\/\/|\/|data:image\/)/i,
  // GitHub attachment links, which carry the uploaded file.
  /https?:\/\/(?:www\.)?github\.com\/user-attachments\/[^\s)>\]]+/i,
  /https?:\/\/user-images\.githubusercontent\.com\/[^\s)>\]]+/i,
  /^[ \t]*No visual proof\b/im,
];

const MEDIA_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.mp4',
  '.webm',
  '.mov',
];

// Find a complete URL in a token and parse it. A host name in prose has no
// scheme, and a host inside a query string belongs to whatever URL precedes
// it, so neither can stand in for an attachment.
function* parsedUrls(text) {
  for (const token of text.split(/\s+/)) {
    const lower = token.toLowerCase();
    const httpsAt = lower.indexOf('https://');
    const httpAt = lower.indexOf('http://');
    const at =
      httpsAt === -1
        ? httpAt
        : httpAt === -1
          ? httpsAt
          : Math.min(httpsAt, httpAt);
    if (at === -1) continue;
    const candidate = token.slice(at).replace(/[)>"'\],.;!?}]+$/, '');
    try {
      yield new URL(candidate);
    } catch {
      // Not a complete URL.
    }
  }
}

function hasMediaUrl(text) {
  for (const url of parsedUrls(text)) {
    const path = url.pathname.toLowerCase();
    if (MEDIA_EXTENSIONS.some((extension) => path.endsWith(extension))) {
      return true;
    }
  }
  return false;
}

function hasVideoLink(text) {
  for (const url of parsedUrls(text)) {
    const host = url.hostname.toLowerCase();
    const path = url.pathname;
    if (host === 'youtube.com' || host === 'www.youtube.com') {
      if (path === '/watch' && (url.searchParams.get('v') ?? '') !== '') {
        return true;
      }
      if (path.startsWith('/shorts/') && path.length > '/shorts/'.length) {
        return true;
      }
    }
    if (host === 'youtu.be' && path.length > 1) return true;
    if (host === 'loom.com' || host === 'www.loom.com') {
      if (
        (path.startsWith('/share/') || path.startsWith('/embed/')) &&
        path.length > '/share/'.length
      ) {
        return true;
      }
    }
    if (host === 'vimeo.com' || host === 'www.vimeo.com') {
      if (/^\/\d+\/?$/.test(path)) return true;
    }
  }
  return false;
}

const hasProof =
  proofPatterns.some((pattern) => pattern.test(visualProof)) ||
  hasMediaUrl(visualProof) ||
  hasVideoLink(visualProof);

if (!hasProof) {
  console.error(
    'Visual Proof must attach a screenshot or video, or say "No visual proof" ' +
      'with a one-line reason. A description of an image is not proof.',
  );
  process.exit(1);
}
