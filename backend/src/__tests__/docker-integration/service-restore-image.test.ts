/**
 * Docker-backed: restoring one service starts the image the restore is for, or
 * changes nothing. Driven through the routes with the real Compose CLI and a
 * real daemon; only the scanner's answer is given.
 * Skipped when Docker is unavailable.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from '../helpers/setupTestDb';

function docker(args: string[], cwd?: string): string {
  return execFileSync('docker', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 120_000 }).trim();
}

function dockerAvailable(): boolean {
  try {
    docker(['info']);
    return true;
  } catch {
    return false;
  }
}

const REPO = 'sencho-service-restore-test';
const TAG = `${REPO}:app`;
const OTHER_TAG = `${REPO}:other`;
const PREVIOUS = 'busybox:1.36.1';
const UPDATED = 'busybox:1.36.0';
const OTHER = 'busybox:1.35.0';
const OTHER_PLATFORM_PREVIOUS = 'busybox:1.34.1';
const OTHER_PLATFORM_UPDATED = 'busybox:1.34.0';

describe.skipIf(!dockerAvailable())('restoring one service', () => {
  let tmpDir: string;
  let base: string;
  let app: import('express').Express;
  let cookie: string;
  let count = 0;
  let stack: string;
  /** Images the scanner finds a critical vulnerability in. */
  let critical: string[];
  /** Runs once, while the policy judges the next image. */
  let duringScan: (() => void) | null;

  const imageId = (ref: string) => docker(['image', 'inspect', ref, '--format', '{{.Id}}']);
  const write = (image: string, ...lines: string[]) => fs.writeFileSync(path.join(base, stack, 'compose.yaml'), [
    'services:',
    '  web:',
    ...(image ? [`    image: ${image}`] : []),
    '    pull_policy: never',
    '    command: ["sleep", "3600"]',
    '    stop_grace_period: 0s',
    ...lines.map((line) => `    ${line}`),
    '  side:',
    `    image: ${OTHER}`,
    '    pull_policy: never',
    '    command: ["sleep", "3600"]',
    '    stop_grace_period: 0s',
    '',
  ].join('\n'));
  const container = () => {
    const id = docker(['ps', '-q', '--no-trunc', '--filter', `label=com.docker.compose.project=${stack}`, '--filter', 'label=com.docker.compose.service=web']);
    return { id, image: docker(['inspect', id, '--format', '{{.Image}}']) };
  };
  const state = () => ({
    container: container(),
    tags: docker(['images', '--no-trunc', '--format', '{{.Repository}}:{{.Tag}} {{.ID}}', REPO]).split('\n').sort(),
    file: fs.readFileSync(path.join(base, stack, 'compose.yaml'), 'utf8'),
  });
  const post = (action: string, body: object = {}) =>
    request(app).post(`/api/stacks/${stack}/services/web/${action}`).set('Cookie', cookie).send(body);
  const offered = async () => (await request(app).get(`/api/stacks/${stack}/services/web/recovery`).set('Cookie', cookie)).body.recovery;

  /** A stack whose `web` ran the previous image and was then updated on its own. */
  async function updated(lines: string[] = [], to = UPDATED): Promise<{ recoveryId: string; previous: string }> {
    write(TAG, ...lines);
    docker(['compose', 'up', '-d', '--pull', 'never', '--no-build'], path.join(base, stack));
    const previous = container().image;
    if (lines.every((line) => !line.startsWith('build'))) docker(['tag', to, TAG]);
    const res = await post('update');
    expect(res.body).toMatchObject({ recoveryAvailable: true });
    expect(res.status).toBe(200);
    expect(container().image).not.toBe(previous);
    return { recoveryId: res.body.recoveryId, previous };
  }

  beforeAll(async () => {
    tmpDir = await setupTestDb();
    base = process.env.COMPOSE_DIR!;
    for (const image of [PREVIOUS, UPDATED, OTHER]) docker(['pull', '-q', image]);
    ({ app } = await import('../../index'));
    cookie = await loginAsTestAdmin(app);
    const { DatabaseService } = await import('../../services/DatabaseService');
    DatabaseService.getInstance().createScanPolicy({
      name: 'gate', node_id: null, node_identity: '', stack_pattern: null, max_severity: 'HIGH',
      block_on_deploy: 1, block_on_severity: 1, block_on_kev: 0, block_on_fixable: 0, enabled: 1, replicated_from_control: 0,
    });
  }, 300_000);

  beforeEach(async () => {
    count += 1;
    stack = `svcrestore${count}`;
    fs.mkdirSync(path.join(base, stack));
    docker(['tag', PREVIOUS, TAG]);
    docker(['tag', OTHER, OTHER_TAG]);
    critical = [];
    duringScan = null;
    const TrivyService = (await import('../../services/TrivyService')).default;
    vi.spyOn(TrivyService.getInstance(), 'isTrivyAvailable').mockReturnValue(true);
    vi.spyOn(TrivyService.getInstance(), 'scanImagePreflight').mockImplementation(async (ref) => {
      // A variant the daemon does not read by default is named as a registry serves it.
      const id = (() => { try { return imageId(ref); } catch { return ref.split('@')[1]; } })();
      duringScan?.();
      duringScan = null;
      return {
        id: 1, status: 'completed', highest_severity: critical.includes(id) ? 'CRITICAL' : 'LOW', scanned_at: Date.now(), image_digest: id,
      } as never;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    docker(['compose', 'down', '--remove-orphans', '-t', '0'], path.join(base, stack));
  });

  afterAll(() => {
    for (const tag of [TAG, OTHER_TAG]) {
      try { docker(['rmi', '-f', tag]); } catch { /* already gone */ }
    }
    cleanupTestDb(tmpDir);
  });

  it('starts the previous image on a platform other than the one of the node', async () => {
    const platform = docker(['version', '--format', '{{.Server.Arch}}']) === 'amd64' ? 'linux/386' : 'linux/arm/v7';
    // Where the image store keeps several platforms, the node then holds both.
    for (const image of [OTHER_PLATFORM_PREVIOUS, OTHER_PLATFORM_UPDATED]) {
      docker(['pull', '-q', image]);
      docker(['pull', '-q', '--platform', platform, image]);
    }
    docker(['tag', OTHER_PLATFORM_PREVIOUS, TAG]);
    const { recoveryId, previous } = await updated([`platform: ${platform}`], OTHER_PLATFORM_UPDATED);
    const res = await post('restore', { recoveryId });
    expect(res.body).toMatchObject({ newImageId: previous });
    expect(res.status).toBe(200);
    expect(container().image).toBe(previous);
  });

  const BUILD = ['build:', '  context: .', `  dockerfile_inline: "FROM ${UPDATED}\\nLABEL restore=test"`];

  it.each<[string, string[]]>([
    ['an image', []],
    ['an image it builds', BUILD],
  ])('starts the previous image of a service with %s', async (_name, lines) => {
    const { recoveryId, previous } = await updated(lines);
    const res = await post('restore', { recoveryId });
    expect(res.body).toMatchObject({ newImageId: previous });
    expect(res.status).toBe(200);
    expect(container().image).toBe(previous);
  });

  it.each<[string, () => string]>([
    ['by its local ID', () => imageId(PREVIOUS)],
    ['by its digest', () => docker(['image', 'inspect', PREVIOUS, '--format', '{{index .RepoDigests 0}}'])],
    ['under another tag', () => PREVIOUS],
  ])('starts the previous image when the Compose file names it %s, and moves no tag', async (_name, ref) => {
    const { recoveryId, previous } = await updated();
    write(ref());
    const { tags } = state();
    const res = await post('restore', { recoveryId });
    expect(res.body).toMatchObject({ newImageId: previous });
    expect(container().image).toBe(previous);
    expect(state().tags).toEqual(tags);
  });

  it.each<[string, () => string]>([
    ['a tag', () => OTHER_TAG],
    ['a local ID', () => imageId(OTHER)],
    ['a digest', () => docker(['image', 'inspect', OTHER, '--format', '{{index .RepoDigests 0}}'])],
    ['a tag the node does not hold', () => `${REPO}:missing`],
  ])('changes nothing when the Compose file names another image by %s', async (_name, ref) => {
    const { recoveryId, previous } = await updated();
    critical = [imageId(OTHER)];
    write(ref());
    const before = state();
    const res = await post('restore', { recoveryId });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'service_image_changed', recoveryId });
    expect(state()).toEqual(before);

    // The offer stands, and works once the file names the image again.
    expect(await offered()).toMatchObject({ id: recoveryId });
    write(TAG);
    expect((await post('restore', { recoveryId })).status).toBe(200);
    expect(container().image).toBe(previous);
  });

  it('changes nothing when the Compose file no longer names an image for a service it builds', async () => {
    const { recoveryId } = await updated(BUILD);
    write('', ...BUILD);
    const before = state();
    const res = await post('restore', { recoveryId });
    expect(res.body).toMatchObject({ code: 'service_image_changed' });
    expect(state()).toEqual(before);
  });

  it('changes nothing when the Compose file is saved with another image while the policy judges', async () => {
    const { recoveryId } = await updated();
    const before = state();
    duringScan = () => write(OTHER_TAG);
    const res = await post('restore', { recoveryId });
    expect(res.body).toMatchObject({ code: 'service_image_changed' });
    const { file, ...rest } = state();
    expect(file).toContain(OTHER_TAG);
    expect(rest).toEqual({ container: before.container, tags: before.tags });
  });

  it('is refused when the policy blocks the previous image', async () => {
    const { recoveryId, previous } = await updated();
    critical = [previous];
    const before = state();
    const res = await post('restore', { recoveryId });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'policy_blocked' });
    expect(state()).toEqual(before);
  });

  it('leaves an updated service alone when the Compose file is saved with another image during the update', async () => {
    write(TAG);
    docker(['compose', 'up', '-d', '--pull', 'never'], path.join(base, stack));
    docker(['tag', UPDATED, TAG]);
    critical = [imageId(OTHER)];
    const before = state();
    duringScan = () => write(OTHER_TAG);
    const res = await post('update');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'service_image_changed' });
    expect(state().container).toEqual(before.container);
  });
});
