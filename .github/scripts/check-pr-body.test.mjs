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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const script = resolve(here, 'check-pr-body.mjs');
const template = resolve(here, '..', 'PULL_REQUEST_TEMPLATE.md');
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

function runBody(bodyText) {
  const path = join(directory, `body-${counter}.md`);
  counter += 1;
  writeFileSync(path, bodyText);
  return spawnSync(process.execPath, [script, path], { encoding: 'utf8' });
}

function run(visualProof) {
  return runBody(body(visualProof));
}

function privateFailure(line, kind) {
  return (
    `private-tracker-reference-in-pr-body: the body cites the private tracker at line ${line} (${kind}). ` +
    'Remove every private tracker identifier, the tracker name and its host from the whole body; ' +
    'the Linked Issue section names only public GitHub issues, discussions or pull requests ' +
    'and reads "No public issue" when there is none.\n'
  );
}

describe('Private tracker references', () => {
  it('rejects an issue identifier outside the Linked Issue section', () => {
    const result = runBody(
      body('No visual proof: tests').replace(
        'What changed.',
        'Follow-up from SEN-1234.',
      ),
    );

    assert.equal(result.status, 1);
    assert.equal(result.stderr, privateFailure(5, 'issue identifier'));
  });

  it('rejects the tracker name in the Linked Issue section', () => {
    const result = runBody(
      body('No visual proof: tests').replace('Fixes #1', 'Tracked in Miotsu'),
    );

    assert.equal(result.status, 1);
    assert.equal(result.stderr, privateFailure(11, 'tracker name'));
  });

  it('rejects the tracker host inside an HTML comment', () => {
    const result = runBody(
      body('No visual proof: tests').replace(
        'What changed.',
        '<!-- See miotsu.saelix.com -->',
      ),
    );

    assert.equal(result.status, 1);
    assert.equal(result.stderr, privateFailure(5, 'tracker host'));
  });

  it('accepts "No public issue" when there is no public issue', () => {
    const result = runBody(
      body('No visual proof: tests').replace('Fixes #1', 'No public issue'),
    );

    assert.equal(result.status, 0, result.stderr);
  });
});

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

describe('Visual Proof proof shapes', () => {
  it('rejects prose that names the attachment host', () => {
    const result = run('Screenshots will be uploaded to user-attachments later.');

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('rejects prose that names a video host', () => {
    const result = run('See youtube.com for a demo.');

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('rejects a bare user-images host word', () => {
    const result = run('user-images.githubusercontent.com');

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('rejects a sentence that names the loom host', () => {
    const result = run('The loom.com recording is not attached yet.');

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('rejects a markdown image whose target is prose', () => {
    const result = run('![Card](the screenshot will be attached later)');

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('accepts a real image URL', () => {
    const result = run(
      '![Card](https://private-user-images.githubusercontent.com/1/card.png)',
    );

    assert.equal(result.status, 0, result.stderr);
  });

  it('rejects a URL whose path only contains a media extension', () => {
    const result = run('https://example.com/report.png.txt');

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('rejects a media extension that appears only in the query', () => {
    const result = run('https://example.com/?file=report.png');

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('accepts a signed media URL whose path ends in the extension', () => {
    const result = run(
      'https://cdn.example.com/shot.png?X-Amz-Signature=abc&Expires=1',
    );

    assert.equal(result.status, 0, result.stderr);
  });

  it('accepts a real GitHub attachment link', () => {
    const result = run(
      'https://github.com/user-attachments/assets/1ac5c0d7-fdd0-4304-9805-a602e4589854',
    );

    assert.equal(result.status, 0, result.stderr);
  });

  it('accepts an HTML image with a source', () => {
    const result = run(
      '<img src="https://example.com/card.png" alt="Card" width="384">',
    );

    assert.equal(result.status, 0, result.stderr);
  });

  it('accepts a video link with a real path', () => {
    const result = run('https://www.youtube.com/watch?v=abc123');

    assert.equal(result.status, 0, result.stderr);
  });

  it('accepts the fallback line', () => {
    const result = run('No visual proof: backend-only change');

    assert.equal(result.status, 0, result.stderr);
  });

  it('rejects the raw template with comments and no content', () => {
    const result = runBody(readFileSync(template, 'utf8'));

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });

  it('rejects a descriptive paragraph body', () => {
    const result = run(
      'Independent visual check passed at this head. The card renders at ' +
        'desktop and mobile with labelled controls. Screenshots are held in ' +
        'the private delivery record: card desktop and mobile.',
    );

    assert.equal(result.status, 1);
    assert.equal(result.stderr, FAILURE);
  });
});
