/**
 * Docker-backed: restoring or updating one service starts the image the policy
 * judged, or leaves its container alone. Driven through the routes with the real Compose CLI and a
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
/** A registry tag these tests also hold as another image. */
const REGISTRY_TAG = 'busybox:1.33.1';
const OTHER_PLATFORM_PREVIOUS = 'busybox:1.34.1';
const OTHER_PLATFORM_UPDATED = 'busybox:1.34.0';

/** The hook cases need a Compose that knows `pre_start`. */
function composeKnowsHooks(): boolean {
  try {
    execFileSync('docker', ['compose', '-f', '-', 'config', '--quiet'], {
      input: 'name: probe\nservices:\n  web:\n    image: web:1\n    pre_start:\n      - command: ["true"]\n',
      stdio: ['pipe', 'ignore', 'ignore'], timeout: 30_000,
    });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!dockerAvailable())('restoring or updating one service', () => {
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
    ...(lines.some((line) => line.startsWith('pull_policy')) ? [] : ['    pull_policy: never']),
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

  const up = () => docker(['compose', 'up', '-d', '--pull', 'never', '--no-build'], path.join(base, stack));
  /** Runs `change` when Compose is about to start the service, after every check. */
  async function asComposeStarts(change: () => void): Promise<void> {
    const { ComposeService } = await import('../../services/ComposeService');
    const prototype = ComposeService.prototype as unknown as { execute: (command: string, args: string[], ...rest: unknown[]) => Promise<void> };
    const execute = prototype.execute;
    vi.spyOn(prototype, 'execute').mockImplementation(function (this: unknown, command, args, ...rest) {
      if (args.includes('up')) change();
      return execute.call(this, command, args, ...rest);
    });
  }

  /** A stack whose `web` ran the previous image and was then updated on its own. */
  async function updated(lines: string[] = [], to = UPDATED): Promise<{ recoveryId: string; previous: string }> {
    write(TAG, ...lines);
    up();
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
    for (const tag of [TAG, OTHER_TAG, REGISTRY_TAG]) {
      try { docker(['rmi', '-f', tag]); } catch { /* already gone */ }
    }
    cleanupTestDb(tmpDir);
  });

  /** Holds both images for a platform other than the one of the node, and returns it. */
  function otherPlatform(): string {
    const platform = docker(['version', '--format', '{{.Server.Arch}}']) === 'amd64' ? 'linux/386' : 'linux/arm/v7';
    // Where the image store keeps several platforms, the node then holds both.
    for (const image of [OTHER_PLATFORM_PREVIOUS, OTHER_PLATFORM_UPDATED]) {
      docker(['pull', '-q', image]);
      docker(['pull', '-q', '--platform', platform, image]);
    }
    docker(['tag', OTHER_PLATFORM_PREVIOUS, TAG]);
    return platform;
  }

  it('starts the previous image on a platform other than the one of the node', async () => {
    const platform = otherPlatform();
    const { recoveryId, previous } = await updated([`platform: ${platform}`], OTHER_PLATFORM_UPDATED);
    const res = await post('restore', { recoveryId });
    expect(res.body).toMatchObject({ newImageId: previous });
    expect(res.status).toBe(200);
    expect(container().image).toBe(previous);
  });

  const BUILD = ['build:', '  context: .', `  dockerfile_inline: "FROM ${UPDATED}\\nLABEL restore=test"`];
  const built = (version: string) => ['build:', '  context: .', `  dockerfile_inline: "FROM ${UPDATED}\\nLABEL version=${version}"`];

  it.each<[string, string[]]>([
    ['an image', []],
    ['an image it builds', BUILD],
    ['an image it builds on every start', ['pull_policy: build', ...BUILD]],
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

  it('starts the previous image when the Compose file spells its tag in full', async () => {
    const { recoveryId, previous } = await updated();
    write(`docker.io/library/${TAG}`);
    const res = await post('restore', { recoveryId });
    expect(res.body).toMatchObject({ newImageId: previous });
    expect(container().image).toBe(previous);
  });

  it.each<[string, () => string, () => string]>([
    ['the tag it ran as', () => TAG, () => TAG],
    ['its local ID when that tag has moved', () => OTHER_TAG, () => imageId(PREVIOUS)],
  ])('names the previous image by %s after an update to a local ID, and starts it once the file does', async (_name, moved, expected) => {
    write(TAG);
    up();
    const previous = container().image;
    write(imageId(UPDATED));
    const { body: { recoveryId } } = await post('update');
    docker(['tag', moved() === TAG ? PREVIOUS : OTHER, TAG]);
    const refused = await post('restore', { recoveryId });
    expect(refused.body).toMatchObject({ code: 'service_image_changed' });
    const named = /this restore is for "([^"]+)"/.exec(refused.body.error)?.[1] ?? '';
    expect(named).toBe(expected());
    write(named);
    expect((await post('restore', { recoveryId })).body).toMatchObject({ newImageId: previous });
    expect(container().image).toBe(previous);
  });

  it.each<[string, (id: string) => string]>([
    ['whole', (id) => id],
    ['shortened', (id) => id.slice(0, 'sha256:'.length + 12)],
  ])('updates and restores a service that is given by its %s ID, and moves no tag', async (_name, form) => {
    const [previous, next] = [imageId(PREVIOUS), imageId(UPDATED)];
    write(form(previous));
    up();
    const { tags } = state();

    // The policy judges the image the ID names.
    write(form(next));
    critical = [next];
    expect((await post('update')).body).toMatchObject({ code: 'policy_blocked' });
    expect(container().image).toBe(previous);
    critical = [];
    const update = await post('update');
    expect(update.body).toMatchObject({ recoveryAvailable: true, newImageId: next });
    expect(update.status).toBe(200);
    expect(container().image).toBe(next);

    write(form(previous));
    const { recoveryId } = update.body;
    critical = [previous];
    expect((await post('restore', { recoveryId })).body).toMatchObject({ code: 'policy_blocked' });
    expect(container().image).toBe(next);
    critical = [];
    const restore = await post('restore', { recoveryId });
    expect(restore.body).toMatchObject({ newImageId: previous });
    expect(restore.status).toBe(200);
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
    up();
    docker(['tag', UPDATED, TAG]);
    critical = [imageId(OTHER)];
    const before = state();
    duringScan = () => write(OTHER_TAG);
    const res = await post('update');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'service_image_changed' });
    expect(state().container).toEqual(before.container);
  });

  it('updates a service to the image the registry has under its tag', async () => {
    docker(['pull', '-q', REGISTRY_TAG]);
    const latest = imageId(REGISTRY_TAG);
    docker(['tag', PREVIOUS, REGISTRY_TAG]);
    write(REGISTRY_TAG, 'pull_policy: always');
    up();
    const res = await post('update');
    expect(res.body).toMatchObject({ newImageId: latest });
    expect(res.status).toBe(200);
  });

  it('leaves an updated service alone when the Compose file starts to pull its image during the update', async () => {
    docker(['pull', '-q', REGISTRY_TAG]);
    critical = [imageId(REGISTRY_TAG)];
    docker(['tag', PREVIOUS, REGISTRY_TAG]);
    write(REGISTRY_TAG);
    up();
    const before = container();
    duringScan = () => write(REGISTRY_TAG, 'pull_policy: always');
    const res = await post('update');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'service_image_changed' });
    expect(container()).toEqual(before);
    // The next update judges the image that was pulled.
    expect((await post('update')).body).toMatchObject({ code: 'policy_blocked' });
    expect(container()).toEqual(before);
  });

  it('updates a service to the image it builds when Compose names it with an underscore and an older image has the other name', async () => {
    fs.writeFileSync(path.join(base, stack, '.env'), 'COMPOSE_COMPATIBILITY=true\n');
    docker(['tag', OTHER, `${stack}-web`]);
    write('', ...built('1'));
    docker(['compose', 'build'], path.join(base, stack));
    up();
    const previous = container().image;
    write('', ...built('2'));
    const res = await post('update');
    expect(res.body).not.toHaveProperty('code');
    expect(res.status).toBe(200);
    expect(container().image).not.toBe(previous);
    expect(container().image).toBe(imageId(`${stack}_web`));
    docker(['rmi', '-f', `${stack}-web`, `${stack}_web`]);
  });

  it('leaves an updated service alone when its tag moves to another image during the update', async () => {
    write(TAG);
    up();
    docker(['tag', UPDATED, TAG]);
    critical = [imageId(OTHER)];
    const before = container();
    duringScan = () => docker(['tag', OTHER, TAG]);
    const res = await post('update');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'service_image_changed' });
    expect(container()).toEqual(before);
  });

  it('does not report an update as done when Compose started another image', async () => {
    write(TAG);
    up();
    docker(['tag', UPDATED, TAG]);
    await asComposeStarts(() => write(OTHER_TAG));
    const res = await post('update');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body).toMatchObject({ code: 'service_update_replica_divergence' });
  });

  it('does not report a restore as done when Compose started another image, and still offers it', async () => {
    const { recoveryId, previous } = await updated();
    await asComposeStarts(() => write(OTHER_TAG));
    const res = await post('restore', { recoveryId });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body).toMatchObject({ code: 'restore_replica_divergence' });
    vi.restoreAllMocks();
    write(TAG);
    expect((await post('restore', { recoveryId })).body).toMatchObject({ newImageId: previous });
  });

  describe.skipIf(!composeKnowsHooks())('with a hook', () => {
    const hook = (image: string) => ['pre_start:', `  - image: ${image}`, '    command: ["true"]'];

    it.each<[string, string, () => string]>([
      ['the name Compose gives it', '', () => `${stack}-web`],
      ['another spelling of its name', `${REPO}-built`, () => `${REPO}-built:latest`],
    ])('updates a service whose hook runs the image it builds, under %s', async (_name, image, name) => {
      write(image, ...built('1'), ...hook(name()));
      docker(['compose', 'build'], path.join(base, stack));
      up();
      const previous = container().image;
      write(image, ...built('2'), ...hook(name()));
      const res = await post('update');
      expect(res.body).not.toHaveProperty('code');
      expect(res.status).toBe(200);
      expect(container().image).not.toBe(previous);
      expect(container().image).toBe(imageId(name()));
      docker(['rmi', '-f', name()]);
    });

    it.each([
      ['a hyphen', '-', '_', ''],
      ['an underscore', '_', '-', 'COMPOSE_COMPATIBILITY=true\n'],
    ])('updates a service whose hook runs the image it builds, named with %s, when another service has the other name', async (_name, own, other, env) => {
      const name = `${stack}${own}web`;
      docker(['tag', OTHER, `${stack}${other}web`]);
      fs.writeFileSync(path.join(base, stack, '.env'), env);
      const file = path.join(base, stack, 'compose.yaml');
      const save = (version: string) => {
        write('', ...built(version), ...hook(name));
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(`image: ${OTHER}`, `image: ${stack}${other}web`));
      };
      save('1');
      docker(['compose', 'build'], path.join(base, stack));
      up();
      const previous = container().image;
      save('2');
      const res = await post('update');
      expect(res.body).not.toHaveProperty('code');
      expect(res.status).toBe(200);
      expect(container().image).not.toBe(previous);
      expect(container().image).toBe(imageId(name));
      docker(['rmi', '-f', name, `${stack}${other}web`]);
    });

    it.each([
      ['the platform of the node', false],
      ['another platform', true],
    ])('updates a service whose hook runs its image to the image the registry has, on %s', async (_name, other) => {
      const platform = other ? [`platform: ${otherPlatform()}`] : [];
      docker(['tag', other ? OTHER_PLATFORM_PREVIOUS : PREVIOUS, REGISTRY_TAG]);
      write(REGISTRY_TAG, ...platform, 'pull_policy: always', 'pre_start:', '  - command: ["true"]');
      up();
      const previous = container().image;
      const res = await post('update');
      expect(res.body).not.toHaveProperty('code');
      expect(res.status).toBe(200);
      expect(container().image).not.toBe(previous);
      expect(container().image).toBe(imageId(REGISTRY_TAG));
    });

    it.each(['restore', 'update'])('leaves a service on another platform alone when a hook that runs its image is added during the %s', async (action) => {
      const platform = `platform: ${otherPlatform()}`;
      let body = {};
      if (action === 'restore') {
        body = { recoveryId: (await updated([platform], OTHER_PLATFORM_UPDATED)).recoveryId };
      } else {
        write(TAG, platform);
        up();
        docker(['tag', OTHER_PLATFORM_UPDATED, TAG]);
      }
      const { file, ...before } = state();
      duringScan = () => write(TAG, platform, 'pre_start:', '  - command: ["true"]');
      const res = await post(action, body);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'service_image_changed' });
      expect(state()).toMatchObject(before);
      expect(state().file).not.toBe(file);
    });

    it('leaves a service it pulls alone when the tag of a hook moves again while the policy judges what was pulled', async () => {
      // The node holds another image under both tags, so the update pulls both.
      const hookTag = OTHER_PLATFORM_UPDATED;
      for (const tag of [REGISTRY_TAG, hookTag]) docker(['tag', PREVIOUS, tag]);
      write(REGISTRY_TAG, 'pull_policy: always', ...hook(hookTag));
      up();
      critical = [imageId(OTHER)];
      const before = container();
      const { ComposeService } = await import('../../services/ComposeService');
      const prototype = ComposeService.prototype as unknown as { execute: (command: string, args: string[], ...rest: unknown[]) => Promise<void> };
      const execute = prototype.execute;
      vi.spyOn(prototype, 'execute').mockImplementation(async function (this: unknown, command, args, ...rest) {
        await execute.call(this, command, args, ...rest);
        if (args.includes('pull')) duringScan = () => docker(['tag', OTHER, hookTag]);
      });
      const res = await post('update');
      expect(duringScan).toBeNull();
      docker(['rmi', '-f', hookTag]);
      expect(res.body).toMatchObject({ code: 'service_image_changed' });
      expect(res.status).toBe(409);
      expect(container()).toEqual(before);
    });

    it('leaves a service it builds alone when the tag of a hook moves to another image during the update', async () => {
      write('', ...built('1'), ...hook(TAG));
      docker(['compose', 'build'], path.join(base, stack));
      up();
      critical = [imageId(OTHER)];
      const before = container();
      duringScan = () => docker(['tag', OTHER, TAG]);
      const res = await post('update');
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'service_image_changed' });
      expect(container()).toEqual(before);
    });
  });
});
