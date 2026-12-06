/**
 * Tests for .github/scripts/check-pr-body.mjs
 *
 * Run:  node --test .github/scripts/check-pr-body.test.mjs
 *
 * The Visual Proof section is the one part of the body where a comment could
 * either hide an attachment from review or inject a fake one into the check.
 * These cases run the real command so the exit code and message are what the
 * workflow sees, not a copy of the matching rules.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const script = resolve(
  dirname(fileURLToPath(import.meta.url)),
  'check-pr-body.mjs',
);
const directory = mkdtempSync(join(tmpdir(), 'check-pr-body-'));
let counter = 0;

after(() => {
  rmSync(directory, { recursive: true, force: true });
});

const FAILURE =
  'Visual Proof must attach a screenshot or video, or say "No visual proof" ' +
  'with a one-line reason. A description of an image is not proof.\n';

function body(visualProof) {
  return [
    '## ELI5',
    'A short summary.',
    '',
    '## What Changed',
    'What changed.',
    '',
    '## Why',
    'Why.',
    '',
    '## Linked Issue',
    'Fixes #1',
    '',
    '## Visual Proof',
    visualProof,
    '',
    '## Testing',
    'Tests.',
    '',
    '## Performance',
    'None.',
    '',
    '## Risk',
    '**Level:** Low',
    '',
    '## Checklist',
    '- [x] Small and focused, one concern',
    '',
  ].join('\n');
}

function run(visualProof) {
  const path = join(directory, `body-${counter}.md`);
  counter += 1;
  writeFileSync(path, body(visualProof));
  return spawnSync(process.execPath, [script, path], { encoding: 'utf8' });
}

describe('Visual Proof comments', () => {
  it('accepts a markdown image outside a comment', () => {
    const result = run('![Card](https://example.com/card.png)');

    assert.equal(result.status, 0, result.stderr);
  });

  it('rejects an image inside a comment', () => {
    const result = run('<!-- ![Card](https://example.com/card.png) -->');

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('rejects a description inside a comment', () => {
    const result = run(
      '<!-- The card renders at desktop and mobile with labelled controls. -->',
    );

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('rejects an image after an orphan comment opener', () => {
    const result = run('<!-- orphaned opener\n![Card](https://example.com/card.png)');

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('rejects an image inside a nested opener with one close', () => {
    const result = run('<!-- <!-- ![Card](https://example.com/card.png) -->');

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('rejects a description with a stray close marker', () => {
    const result = run('The card renders at both widths. -->');

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('accepts an image after a complete comment', () => {
    const result = run(
      '<!-- A dropped draft starts here. -->\n![Card](https://example.com/card.png)',
    );

    assert.equal(result.status, 0, result.stderr);
  });

  it('accepts the fallback before a trailing orphan comment', () => {
    const result = run('No visual proof: docs only\n<!-- trailing opener');

    assert.equal(result.status, 0, result.stderr);
  });
});
