/**
 * Pins boot-time cleanup of orphaned sencho-digest-pins-* overlay dirs, and of
 * the private copies of captured projects.
 *
 * Restart mid-reconcile and proxy/Pilot equivalence are not automated here;
 * they need a live daemon and a second node fixture.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { CAPTURED_PROJECT_TEMP_PREFIX, sweepOrphanedCapturedProjects, withCapturedProject } from '../helpers/capturedProject';
import { DIGEST_PIN_TEMP_PREFIX, sweepStaleDigestPinDirs } from '../helpers/digestPinTempDir';

const ONE_HOUR_MS = 60 * 60 * 1000;

function makeTempDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${DIGEST_PIN_TEMP_PREFIX}${label}-`));
  fs.writeFileSync(path.join(dir, 'overlay.yml'), 'services: {}\n');
  return dir;
}

function backdate(dir: string, ageMs: number): void {
  const t = Date.now() - ageMs;
  fs.utimesSync(dir, t / 1000, t / 1000);
}

describe('sweepStaleDigestPinDirs', () => {
  const created: string[] = [];

  beforeEach(() => {
    created.length = 0;
  });

  afterEach(() => {
    for (const d of created) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* noop */ }
    }
  });

  it('removes a sencho-digest-pins-* dir whose mtime is older than 1 hour', async () => {
    const stale = makeTempDir('stale');
    created.push(stale);
    backdate(stale, ONE_HOUR_MS + 5_000);

    await sweepStaleDigestPinDirs();

    expect(fs.existsSync(stale)).toBe(false);
  });

  it('leaves fresh sencho-digest-pins-* dirs untouched', async () => {
    const fresh = makeTempDir('fresh');
    created.push(fresh);

    await sweepStaleDigestPinDirs();

    expect(fs.existsSync(fresh)).toBe(true);
  });

  it('ignores dirs that do not match the prefix', async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'not-digest-pins-'));
    backdate(other, 2 * ONE_HOUR_MS);
    created.push(other);

    await sweepStaleDigestPinDirs();

    expect(fs.existsSync(other)).toBe(true);
  });
});

describe('sweepOrphanedCapturedProjects', () => {
  let outside: string;

  beforeEach(() => {
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-root-'));
    fs.mkdirSync(path.join(outside, 'app'));
    fs.writeFileSync(path.join(outside, 'shared.env'), 'KEPT=1\n');
  });
  afterEach(() => { fs.rmSync(outside, { recursive: true, force: true }); });

  /** The folder a process leaves when it dies while Compose reads the copy. */
  async function crashed(): Promise<string> {
    let left = '';
    await withCapturedProject(path.join(outside, 'app'), async (dir) => {
      fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');
    }, [], async () => [], async ({ dir }) => {
      expect(fs.readFileSync(path.join(dir, '..', 'shared.env'), 'utf8')).toBe('KEPT=1\n');
      const mirror = path.join(fs.realpathSync(os.tmpdir()), path.relative(fs.realpathSync(os.tmpdir()), dir).split(path.sep)[0]);
      left = `${mirror}-crashed`;
      fs.cpSync(mirror, left, { recursive: true, verbatimSymlinks: true });
    });
    expect(path.basename(left).startsWith(CAPTURED_PROJECT_TEMP_PREFIX)).toBe(true);
    return left;
  }

  it('removes a copy left by an earlier process however recent, and nothing it links to', async () => {
    const left = await crashed();
    const beforeThisProcess = Date.now() - process.uptime() * 1000 - 1_000;
    fs.utimesSync(left, beforeThisProcess / 1000, beforeThisProcess / 1000);

    await sweepOrphanedCapturedProjects();

    expect(fs.existsSync(left)).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'shared.env'), 'utf8')).toBe('KEPT=1\n');
    expect(fs.existsSync(path.join(outside, 'app'))).toBe(true);
  });

  it('leaves a copy this process is using', async () => {
    await withCapturedProject(path.join(outside, 'app'), async () => undefined, [], async () => [], async ({ dir }) => {
      await sweepOrphanedCapturedProjects();
      expect(fs.existsSync(dir)).toBe(true);
    });
  });
});
